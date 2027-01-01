/**
 * 本地槽位复用（local slot sharing）。
 *
 * IR 构建期为了暂存表达式中间值、解构的 lref、迭代器状态等，会分配大量临时
 * 绑定；它们按分配顺序各占一个槽位，且永不回收。函数体稍大时槽位数会越过
 * 256，触发字节码操作数与跳转操作数的位宽升级（1 字节 → 2 字节），产物体积
 * 随之非线性膨胀——实测 63 条 `const t = [...a, b]` 语句即可跨线。
 *
 * 这里在 IR 定型后做一次活跃变量分析，把不会同时活跃的临时绑定折叠到同一个
 * 槽位：临时绑定只在自己的函数帧内按槽位读写，也不参与闭包捕获，因此同槽
 * 复用不会改变语义。用户绑定的槽位保持不变（分析器按顺序分配，且可能被嵌套
 * 函数通过 `load-up` 访问）。
 *
 * 复用后的临时绑定会被改写为少量的「槽位绑定」，`locals` 数组因此收缩，
 * 下游「绑定在 [params, ...locals] 中的下标即槽位」的约定无需改动。
 */

import type { BindingId } from "../analysis/binding.js";
import { loopPlanReads, loopPlanWrites, remapLoopPlan } from "./loop-plan.js";
import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type BlockId,
  type FunctionIR,
  type IRInstruction,
} from "./nodes.js";
import { blockSuccessors, controlSuccessors } from "./successors.js";

/** 单个函数内可用的临时槽位数上限（ID 分配按 id * 0x10000 划分空间）。 */
export const MAX_TEMP_SLOTS = 0x10000;

/** 临时绑定判定：ID 落在 IR 构建期分配的区间内。 */
function isTempBinding(id: BindingId): boolean {
  return id >= TEMP_BINDING_BASE;
}

/** 指令对临时绑定的读写集合。返回 undefined 表示该指令不涉及本地槽位。 */
export interface SlotAccess {
  readonly defs: readonly BindingId[];
  readonly uses: readonly BindingId[];
}

export function slotAccess(instruction: IRInstruction): SlotAccess | undefined {
  switch (instruction.op) {
    case "store-local":
    case "store-const-local":
    case "get-property-const-local":
    case "init-binding":
    case "init-const-binding":
    case "init-undefined-binding":
      // 对象来自操作数栈顶，仅目标槽被定义。
      return { defs: [instruction.binding], uses: [] };
    case "init-local-binding":
      // 从源槽读取初值，写入目标槽：源为使用、目标为定义。
      return { defs: [instruction.target], uses: [instruction.source] };
    case "get-property-local-const-store":
      // 从源槽读对象，写入目标槽：源为使用、目标为定义。
      return { defs: [instruction.target], uses: [instruction.source] };
    case "inc-local":
      // 读改写同槽：既是定义也是使用，否则槽位复用会把仍被读取的临时槽回收。
      return { defs: [instruction.binding], uses: [instruction.binding] };
    case "accum-local":
      return {
        defs: [instruction.first],
        uses: [instruction.first, instruction.second],
      };
    case "accum-const-local":
      return { defs: [instruction.binding], uses: [instruction.binding] };
    case "accum-local-index-local":
      return {
        defs: [instruction.target],
        uses: [instruction.target, instruction.base, instruction.index],
      };
    case "accum-index-loop-step":
      // target 累加、index 先读（取元素）后自增，base 只读。
      return {
        defs: [instruction.target, instruction.index],
        uses: [instruction.target, instruction.base, instruction.index],
      };
    case "accum-local-loop-step":
      // target 累加、index 先读后自增，first / bound 只读。
      return {
        defs: [instruction.target, instruction.index],
        uses: [
          instruction.target,
          instruction.first,
          instruction.index,
          instruction.bound,
        ],
      };
    case "accum-local-const-loop-step":
      return {
        defs: [instruction.target, instruction.index],
        uses: [instruction.target, instruction.first, instruction.index],
      };
    case "accum-const-loop-step":
    case "accum-local-mul-const-loop-step":
      return {
        defs: [instruction.target, instruction.index],
        uses: [instruction.target, instruction.index, instruction.bound],
      };
    case "accum-local-arith-loop-step":
      return {
        defs: [instruction.target, instruction.index],
        uses: [
          instruction.target,
          instruction.first,
          instruction.index,
          instruction.bound,
        ],
      };
    case "array-index-accum-loop-step":
      // index / binding / target 均被改写，arr 只读。
      return {
        defs: [instruction.index, instruction.binding, instruction.target],
        uses: [
          instruction.arr,
          instruction.index,
          instruction.binding,
          instruction.target,
        ],
      };
    case "for-in-step":
      // index 先读后自增写，key 命中时写入；obj / keys 只读。
      return {
        defs: [instruction.index, instruction.key],
        uses: [instruction.obj, instruction.keys, instruction.index],
      };
    case "iterator-step-value":
      // iterator 只读，done 缓存写入。
      return {
        defs: [instruction.done],
        uses: [instruction.iterator],
      };
    case "iterator-init":
      // 同时写迭代器槽和 done 槽。
      return {
        defs: [instruction.iterator, instruction.done],
        uses: [],
      };
    case "iterator-close-if-not-done":
      // 读 done 与 iterator 槽。
      return {
        defs: [],
        uses: [instruction.iterator, instruction.done],
      };
    case "accum-local-mul":
      return {
        defs: [instruction.target],
        uses: [instruction.target, instruction.first, instruction.second],
      };
    case "accum-local-mul-const":
      return {
        defs: [instruction.target],
        uses: [instruction.target, instruction.first],
      };
    case "accum-up-local":
      // binding 是父函数上值，不参与本帧槽位；只有 source 是本帧局部槽。
      return { defs: [], uses: [instruction.source] };
    case "accum-up-up":
      // 两个操作数都是父函数上值，不涉及本帧槽位。
      return undefined;
    case "copy-local":
      return { defs: [instruction.target], uses: [instruction.source] };
    case "load-local":
    case "load-local-optional":
    case "get-property-local-const":
      return { defs: [], uses: [instruction.binding] };
    case "optional-get-property-const":
      return { defs: [instruction.target], uses: [instruction.source] };
    case "nullish-select-local":
      // 先读原槽再按条件写回同槽：既是定义也是使用。
      return {
        defs: [instruction.binding],
        uses: [instruction.binding],
      };
    case "cache-bigint-call":
      // 读参数槽与缓存旧值（判断是否已缓存），可能写入缓存槽。
      return {
        defs: [instruction.target],
        uses: [instruction.binding, instruction.target],
      };
    case "set-function-name-key":
      return { defs: [], uses: [instruction.key] };
    case "make-method":
      return instruction.nameKey === undefined
        ? undefined
        : { defs: [], uses: [instruction.nameKey] };
    case "make-object-method":
      return undefined;
    case "get-property-local-dynamic":
      return {
        defs: [],
        uses: [instruction.target, instruction.key],
      };
    case "set-property-local":
      // 三槽均只读，写的是对象属性而不是槽位。
      return {
        defs: [],
        uses: [instruction.obj, instruction.key, instruction.value],
      };
    case "set-property-local-const":
      return {
        defs: [],
        uses: [instruction.obj, instruction.value],
      };
    case "set-property-const-local":
      return {
        defs: [],
        uses: [instruction.obj],
      };
    case "loop-plan":
      return {
        defs: loopPlanWrites(instruction),
        uses: loopPlanReads(instruction),
      };
    case "prop-accum-local":
      // result 既被写入又被重读（写回属性前按展开语义再读槽），同时列为
      // 使用以保证着色时不会与 obj / key / source 共用槽位。
      return {
        defs: [instruction.result],
        uses: [
          instruction.obj,
          instruction.key,
          instruction.source,
          instruction.result,
        ],
      };
    case "prop-accum-const-local":
      return {
        defs: [instruction.result],
        uses: [instruction.obj, instruction.key, instruction.result],
      };
    case "load-local2":
    case "add-locals":
    case "sub-locals":
    case "mul-locals":
    case "div-locals":
    case "mod-locals":
    case "cmp-branch":
    case "cmp-local-prop-const":
    case "cmp-local-prop-chain-const":
      return {
        defs: [],
        uses: [instruction.first, instruction.second],
      };
    case "cmp-local-const":
      return { defs: [], uses: [instruction.first] };
    case "switch-int-table":
      return { defs: [], uses: [] };
    case "inc-cmp-local":
    case "inc-cmp-local-prop-const":
    case "inc-cmp-local-prop-chain-const":
      // first 先自增（读改写），再与 second 比较（只读）。
      return {
        defs: [instruction.first],
        uses: [instruction.first, instruction.second],
      };
    case "iterator-is-fast":
    case "iterator-next-fast-branch":
      return { defs: [], uses: [instruction.iterator] };
    case "iterator-next-branch":
    case "iterator-next-slow-branch":
      return { defs: [], uses: [instruction.iterator, instruction.next] };
    case "check-array-iterable":
      return { defs: [], uses: [instruction.arr] };
    case "array-index-step-branch":
      // index 为读改写（原地自增），arr 只读。
      return {
        defs: [instruction.index],
        uses: [instruction.arr, instruction.index],
      };
    default:
      return undefined;
  }
}

/** 基本块的后继块：正常跳转目标、异常处理器与 finally 清理处理器。 */
function successors(block: BasicBlock): BlockId[] {
  return blockSuccessors(block);
}

/**
 * 绑定状态类指令：写的是 cell 的 initialized / constant / fnName 标志，
 * 不读写值本身，但标志位在初始化之前一直有效。
 *
 * 槽位复用必须把目标绑定视为「从该指令起持续活跃」：否则它可能与另一个
 * 同时活跃的临时槽共槽，`mark-tdz` 把标志位抹掉后紧接着读另一个值就会
 * 误抛 TDZ（内联克隆把用户 let/const 绑定映射到临时槽后即会出现）。
 */
function stateTouchedBinding(
  instruction: IRInstruction,
): BindingId | undefined {
  switch (instruction.op) {
    case "mark-tdz":
    case "mark-const":
    case "refresh-binding":
    case "init-fn-name":
    case "declare-global-lex":
      return instruction.binding;
    default:
      return undefined;
  }
}

/** 块级活跃性数据流（只跟踪临时绑定）。 */
function blockLiveness(
  blocks: readonly BasicBlock[],
  temps: ReadonlySet<BindingId>,
): Map<BlockId, Set<BindingId>> {
  const liveIn = new Map<BlockId, Set<BindingId>>();
  const succ = new Map<BlockId, BlockId[]>();
  for (const block of blocks) {
    liveIn.set(block.id, new Set());
    succ.set(block.id, successors(block));
  }

  // 反向不动点迭代：块内先算 use-before-def，再并入后继的 liveIn。
  let changed = true;
  while (changed) {
    changed = false;
    for (const block of blocks) {
      const out = new Set<BindingId>();
      for (const next of succ.get(block.id) ?? []) {
        for (const id of liveIn.get(next) ?? []) out.add(id);
      }
      // 块内反向扫描：读到的临时绑定若尚未被后面的指令定义，则属于 live-in。
      const live = new Set(out);
      for (let i = block.instructions.length - 1; i >= 0; i--) {
        const state = stateTouchedBinding(block.instructions[i]!);
        if (state !== undefined) {
          if (temps.has(state)) live.add(state);
          continue;
        }
        const access = slotAccess(block.instructions[i]!);
        if (!access) continue;
        for (const def of access.defs) if (temps.has(def)) live.delete(def);
        for (const use of access.uses) if (temps.has(use)) live.add(use);
      }
      const prev = liveIn.get(block.id)!;
      if (prev.size !== live.size || [...live].some((id) => !prev.has(id))) {
        liveIn.set(block.id, live);
        changed = true;
      }
    }
  }
  return liveIn;
}

/** 构造临时绑定的冲突图：同槽即同时活跃，或同一条指令内被同时读取。 */
function buildInterference(
  blocks: readonly BasicBlock[],
  liveIn: Map<BlockId, Set<BindingId>>,
  temps: ReadonlySet<BindingId>,
): Map<BindingId, Set<BindingId>> {
  const graph = new Map<BindingId, Set<BindingId>>();
  const link = (a: BindingId, b: BindingId): void => {
    if (a === b) return;
    let setA = graph.get(a);
    if (!setA) graph.set(a, (setA = new Set()));
    setA.add(b);
    let setB = graph.get(b);
    if (!setB) graph.set(b, (setB = new Set()));
    setB.add(a);
  };

  for (const block of blocks) {
    const succ = successors(block);
    const live = new Set<BindingId>();
    for (const next of succ) {
      for (const id of liveIn.get(next) ?? []) live.add(id);
    }
    for (let i = block.instructions.length - 1; i >= 0; i--) {
      const state = stateTouchedBinding(block.instructions[i]!);
      if (state !== undefined) {
        if (temps.has(state)) {
          for (const other of live) if (temps.has(other)) link(state, other);
          live.add(state);
        }
        continue;
      }
      const access = slotAccess(block.instructions[i]!);
      if (!access) continue;
      // 定值与被定值遮蔽后仍活跃的值互相冲突（后者可能在别的路径上被读到）。
      for (const def of access.defs) {
        if (!temps.has(def)) continue;
        for (const other of live) if (temps.has(other)) link(def, other);
      }
      for (const def of access.defs) if (temps.has(def)) live.delete(def);
      // 同一条指令内被同时读取的槽位不能共槽；copy-local 的 source/target
      // 共用槽位退化为「自我拷贝」，语义等价，不必制造冲突。
      const simultaneous = access.uses.filter((id) => temps.has(id));
      for (let a = 0; a < simultaneous.length; a++) {
        for (let b = a + 1; b < simultaneous.length; b++) {
          link(simultaneous[a]!, simultaneous[b]!);
        }
      }
      for (const use of access.uses) if (temps.has(use)) live.add(use);
    }
  }
  return graph;
}

/**
 * 贪心着色：按冲突度从高到低处理，取邻居未用的最小颜色。
 *
 * 冲突图通常很稀疏（同时活跃的临时值很少），这个启发式足以逼近最优。
 */
function colorTemps(
  temps: readonly BindingId[],
  graph: Map<BindingId, Set<BindingId>>,
): Map<BindingId, number> {
  const order = [...temps].sort((a, b) => {
    const da = graph.get(a)?.size ?? 0;
    const db = graph.get(b)?.size ?? 0;
    return db - da || a - b;
  });
  const colors = new Map<BindingId, number>();
  for (const temp of order) {
    const used = new Set<number>();
    for (const neighbor of graph.get(temp) ?? []) {
      const color = colors.get(neighbor);
      if (color !== undefined) used.add(color);
    }
    let color = 0;
    while (used.has(color)) color++;
    colors.set(temp, color);
  }
  return colors;
}

/** 按映射重写指令中的本地槽位操作数。 */
function rewriteInstruction(
  instruction: IRInstruction,
  remap: (id: BindingId) => BindingId,
): IRInstruction {
  switch (instruction.op) {
    case "load-local":
    case "load-local-optional":
    case "get-property-local-const":
    case "store-local":
    case "store-const-local":
    case "get-property-const-local":
    case "inc-local":
    case "accum-const-local":
    case "nullish-select-local":
    case "declare-global-lex":
    case "mark-const":
    case "refresh-binding":
    case "mark-tdz":
    case "init-binding":
    case "init-const-binding":
    case "init-undefined-binding":
    case "init-fn-name":
      return { ...instruction, binding: remap(instruction.binding) };
    case "init-local-binding":
      return {
        ...instruction,
        target: remap(instruction.target),
        source: remap(instruction.source),
      };
    case "get-property-local-const-store":
      return {
        ...instruction,
        target: remap(instruction.target),
        source: remap(instruction.source),
      };
    case "optional-get-property-const":
      return {
        ...instruction,
        source: remap(instruction.source),
        target: remap(instruction.target),
      };
    case "get-property-local-dynamic":
      return {
        ...instruction,
        target: remap(instruction.target),
        key: remap(instruction.key),
      };
    case "set-property-local":
      return {
        ...instruction,
        obj: remap(instruction.obj),
        key: remap(instruction.key),
        value: remap(instruction.value),
      };
    case "set-property-local-const":
      return {
        ...instruction,
        obj: remap(instruction.obj),
        value: remap(instruction.value),
      };
    case "set-property-const-local":
      return {
        ...instruction,
        obj: remap(instruction.obj),
      };
    case "loop-plan":
      return remapLoopPlan(instruction, remap);
    case "prop-accum-local":
      return {
        ...instruction,
        obj: remap(instruction.obj),
        key: remap(instruction.key),
        source: remap(instruction.source),
        result: remap(instruction.result),
      };
    case "prop-accum-const-local":
      return {
        ...instruction,
        obj: remap(instruction.obj),
        key: remap(instruction.key),
        result: remap(instruction.result),
      };
    case "set-function-name-key":
      return { ...instruction, key: remap(instruction.key) };
    case "make-method":
      return instruction.nameKey === undefined
        ? instruction
        : { ...instruction, nameKey: remap(instruction.nameKey) };
    case "copy-local":
      return {
        ...instruction,
        source: remap(instruction.source),
        target: remap(instruction.target),
      };
    case "cache-bigint-call":
      return {
        ...instruction,
        binding: remap(instruction.binding),
        target: remap(instruction.target),
      };
    case "load-local2":
    case "add-locals":
    case "sub-locals":
    case "mul-locals":
    case "div-locals":
    case "mod-locals":
    case "accum-local":
    case "cmp-branch":
    case "cmp-local-prop-const":
    case "cmp-local-prop-chain-const":
    case "inc-cmp-local":
    case "inc-cmp-local-prop-const":
    case "inc-cmp-local-prop-chain-const":
      return {
        ...instruction,
        first: remap(instruction.first),
        second: remap(instruction.second),
      };
    case "cmp-local-const":
      return {
        ...instruction,
        first: remap(instruction.first),
      };
    case "switch-int-table":
      return instruction;
    case "accum-local-index-local":
      return {
        ...instruction,
        target: remap(instruction.target),
        base: remap(instruction.base),
        index: remap(instruction.index),
      };
    case "accum-index-loop-step":
      return {
        ...instruction,
        target: remap(instruction.target),
        base: remap(instruction.base),
        index: remap(instruction.index),
      };
    case "accum-local-loop-step":
      return {
        ...instruction,
        target: remap(instruction.target),
        first: remap(instruction.first),
        index: remap(instruction.index),
        bound: remap(instruction.bound),
      };
    case "accum-local-const-loop-step":
      return {
        ...instruction,
        target: remap(instruction.target),
        first: remap(instruction.first),
        index: remap(instruction.index),
      };
    case "accum-const-loop-step":
    case "accum-local-mul-const-loop-step":
      return {
        ...instruction,
        target: remap(instruction.target),
        index: remap(instruction.index),
        bound: remap(instruction.bound),
      };
    case "accum-local-arith-loop-step":
      return {
        ...instruction,
        target: remap(instruction.target),
        first: remap(instruction.first),
        index: remap(instruction.index),
        bound: remap(instruction.bound),
      };
    case "array-index-accum-loop-step":
      return {
        ...instruction,
        arr: remap(instruction.arr),
        index: remap(instruction.index),
        binding: remap(instruction.binding),
        target: remap(instruction.target),
      };
    case "accum-local-mul":
      return {
        ...instruction,
        target: remap(instruction.target),
        first: remap(instruction.first),
        second: remap(instruction.second),
      };
    case "accum-local-mul-const":
      return {
        ...instruction,
        target: remap(instruction.target),
        first: remap(instruction.first),
      };
    case "accum-up-local":
      // binding 是父函数上值，不参与本帧槽位折叠；source 是本帧局部槽。
      return { ...instruction, source: remap(instruction.source) };
    case "accum-up-up":
      // 两个操作数都是父函数上值，不涉及本帧槽位。
      return instruction;
    case "check-array-iterable":
      return { ...instruction, arr: remap(instruction.arr) };
    case "array-index-step-branch":
      return {
        ...instruction,
        arr: remap(instruction.arr),
        index: remap(instruction.index),
      };
    case "for-in-step":
      return {
        ...instruction,
        obj: remap(instruction.obj),
        keys: remap(instruction.keys),
        index: remap(instruction.index),
        key: remap(instruction.key),
      };
    case "iterator-step-value":
    case "iterator-init":
    case "iterator-close-if-not-done":
      return {
        ...instruction,
        iterator: remap(instruction.iterator),
        done: remap(instruction.done),
      };
    case "iterator-is-fast":
    case "iterator-next-fast-branch":
      return { ...instruction, iterator: remap(instruction.iterator) };
    case "iterator-next-branch":
    case "iterator-next-slow-branch":
      return {
        ...instruction,
        iterator: remap(instruction.iterator),
        next: remap(instruction.next),
      };
    default:
      return instruction;
  }
}

/**
 * 把不会同时活跃的临时绑定折叠到同一槽位，收缩 `locals` 数组。
 *
 * 结构不合法（临时绑定出现在 `load-up` / `store-up` 等跨帧指令中）时原样返回，
 * 交由 IR 验证器兜底——这类形态本不该出现，但优化 pass 不应掩盖它。
 */
export function shareLocalSlots(ir: FunctionIR): FunctionIR {
  const temps = new Set<BindingId>();
  for (const id of ir.locals) if (isTempBinding(id)) temps.add(id);
  if (temps.size === 0) return ir;

  // 临时绑定若被跨帧访问，说明上游构建有误：不做折叠，保留原状。
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      if (
        (instruction.op === "load-up" || instruction.op === "store-up") &&
        isTempBinding(instruction.binding)
      ) {
        return ir;
      }
    }
  }

  const liveIn = blockLiveness(ir.blocks, temps);
  const graph = buildInterference(ir.blocks, liveIn, temps);
  // 带绑定状态标志（mark-tdz / mark-const 等）的临时槽不与其他临时槽共槽：
  // Cell 的 constant / tdz 标志在槽位生命周期结束后不会自动清除，共槽会让
  // 后续写入被误判为给 const 绑定赋值。
  const stateTouched = new Set<BindingId>();
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      const touched = stateTouchedBinding(instruction);
      if (touched !== undefined && temps.has(touched)) {
        stateTouched.add(touched);
      }
    }
  }
  for (const temp of stateTouched) {
    let set = graph.get(temp);
    if (!set) graph.set(temp, (set = new Set()));
    for (const other of temps) {
      if (other === temp) continue;
      set.add(other);
      let otherSet = graph.get(other);
      if (!otherSet) graph.set(other, (otherSet = new Set()));
      otherSet.add(temp);
    }
  }
  const colors = colorTemps([...temps], graph);

  let slotCount = 0;
  for (const color of colors.values())
    slotCount = Math.max(slotCount, color + 1);
  if (slotCount >= MAX_TEMP_SLOTS) return ir;

  // 每个颜色对应一个新的「槽位绑定」，原临时绑定统一改写到它。
  const slotBinding = new Array<BindingId>(slotCount);
  for (let color = 0; color < slotCount; color++) {
    slotBinding[color] = TEMP_BINDING_BASE + ir.id * MAX_TEMP_SLOTS + color;
  }
  const canonical = new Map<BindingId, BindingId>();
  for (const [temp, color] of colors) canonical.set(temp, slotBinding[color]!);
  const remap = (id: BindingId): BindingId => canonical.get(id) ?? id;

  const userLocals = ir.locals.filter((id) => !isTempBinding(id));
  const blocks = ir.blocks.map((block) => ({
    ...block,
    instructions: block.instructions
      .map((instruction) => rewriteInstruction(instruction, remap))
      // 槽位合并后源与目标可能落在同一槽，退化为自我拷贝：直接删掉。
      .filter(
        (instruction) =>
          !(
            instruction.op === "copy-local" &&
            instruction.source === instruction.target
          ),
      ),
  }));

  return { ...ir, locals: [...userLocals, ...slotBinding], blocks };
}

/**
 * 证明 `iterator-next-branch` 的两个槽可以跳过运行时的 `initialized` 检查。
 *
 * `for…of` 的迭代器与 `next` 是编译器生成的临时槽：循环前置块一次性赋值，
 * 循环内只读。两条条件联合即可排除 TDZ 与循环内改写：
 * 1. 全函数内该临时绑定恰好只有一个定值（slotAccess 覆盖的写槽指令）；
 * 2. 必达初始化数据流证明到达 `iterator-next-branch` 时该定值已经执行。
 * 被闭包捕获或被绑定状态类指令（TDZ / 初始化标记等）触及的槽一律保守排除。
 *
 * 必须在 `shareLocalSlots` 之前运行：槽位复用会把多个互不重叠的临时绑定
 * 合并成同一个 BindingId，合并后就无法按「单一定值」证明了。
 */
export function proveIteratorNextSlots(
  ir: FunctionIR,
  captured: ReadonlySet<BindingId>,
): FunctionIR {
  let hasCandidate = false;
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      if (instruction.op === "iterator-next-branch" && !instruction.unchecked) {
        hasCandidate = true;
      }
    }
  }
  if (!hasCandidate) return ir;

  const defCount = new Map<BindingId, number>();
  const stateTouched = new Set<BindingId>();
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      const access = slotAccess(instruction);
      if (access !== undefined) {
        for (const def of access.defs) {
          defCount.set(def, (defCount.get(def) ?? 0) + 1);
        }
      }
      // 这些指令会改写 cell 的初始化状态或经上值间接改写，保守排除其绑定。
      switch (instruction.op) {
        case "mark-tdz":
        case "refresh-binding":
        case "init-binding":
        case "init-fn-name":
        case "mark-const":
        case "declare-global-lex":
        case "store-up":
          stateTouched.add(instruction.binding);
          break;
      }
    }
  }

  const safeSlot = (binding: BindingId): boolean =>
    isTempBinding(binding) &&
    !captured.has(binding) &&
    !stateTouched.has(binding) &&
    defCount.get(binding) === 1;

  // 必达初始化的最大不动点：非入口块从「全部已初始化」向下收敛，
  // 循环回边才能把循环头之前已执行的定值传播回循环体（与
  // collectUninitializedReads 的数据流方向一致）。异常处理器入口不参与注解，
  // 也不把入口处「全部已初始化」的乐观假设传播给正常后继。
  const handlerIds = new Set<BlockId>();
  for (const block of ir.blocks) {
    if (block.handler !== undefined) handlerIds.add(block.handler);
    if (block.finallyHandler !== undefined)
      handlerIds.add(block.finallyHandler);
  }
  const preds = new Map<BlockId, BlockId[]>();
  for (const block of ir.blocks) {
    if (handlerIds.has(block.id)) continue;
    for (const next of controlSuccessors(block)) {
      const list = preds.get(next) ?? [];
      list.push(block.id);
      preds.set(next, list);
    }
  }
  const all = new Set<BindingId>([...ir.params, ...ir.locals]);
  const entryState = new Map<BlockId, Set<BindingId>>();
  const exitState = new Map<BlockId, Set<BindingId>>();
  for (const block of ir.blocks) {
    entryState.set(
      block.id,
      block.id === ir.entry ? new Set(ir.params) : new Set(all),
    );
    exitState.set(
      block.id,
      block.id === ir.entry ? new Set(ir.params) : new Set(all),
    );
  }
  let changed = true;
  let rounds = 0;
  while (changed && rounds++ < 100) {
    changed = false;
    for (const block of ir.blocks) {
      let incoming: Set<BindingId>;
      if (block.id === ir.entry) {
        incoming = new Set(ir.params);
      } else {
        const list = preds.get(block.id) ?? [];
        incoming =
          list.length === 0
            ? new Set(all)
            : new Set(exitState.get(list[0]!) ?? []);
        for (let i = 1; i < list.length; i++) {
          const other = exitState.get(list[i]!) ?? new Set<BindingId>();
          for (const id of [...incoming])
            if (!other.has(id)) incoming.delete(id);
        }
      }
      entryState.set(block.id, incoming);
      const outgoing = new Set(incoming);
      for (const instruction of block.instructions) {
        const access = slotAccess(instruction);
        if (access !== undefined) {
          for (const def of access.defs) outgoing.add(def);
        }
      }
      const prev = exitState.get(block.id)!;
      if (
        prev.size !== outgoing.size ||
        [...prev].some((id) => !outgoing.has(id))
      ) {
        exitState.set(block.id, outgoing);
        changed = true;
      }
    }
  }

  let annotated = false;
  const newBlocks = ir.blocks.map((block) => {
    const current = new Set(entryState.get(block.id)!);
    let blockChanged = false;
    const instructions = block.instructions.map((instruction) => {
      if (
        instruction.op === "iterator-next-branch" &&
        !instruction.unchecked &&
        !handlerIds.has(block.id) &&
        safeSlot(instruction.iterator) &&
        safeSlot(instruction.next) &&
        current.has(instruction.iterator) &&
        current.has(instruction.next)
      ) {
        blockChanged = true;
        return { ...instruction, unchecked: true };
      }
      const access = slotAccess(instruction);
      if (access !== undefined) {
        for (const def of access.defs) current.add(def);
      }
      return instruction;
    });
    if (blockChanged) annotated = true;
    return blockChanged ? { ...block, instructions } : block;
  });
  return annotated ? { ...ir, blocks: newBlocks } : ir;
}
