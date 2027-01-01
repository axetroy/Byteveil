/**
 * 中端数据流优化：跨块常量传播 + 死存储删除。
 *
 * 构建出的 IR 与字节码同构（`push-const` / `load-local` / `binary` 一一对应），
 * 只靠相邻指令的窥孔融合能吃掉的冗余有限。这里补一层前向数据流：
 *
 * 1. **常量传播**：跟踪每个本地槽位在所有路径上是否恒为某个字面量。
 *    替换本身不是目的——`load-local K`（2 字节）换成 `push-const 3`（2 字节）
 *    体积一样，反而会让窥孔融合失去 `add-locals`（3 字节）这种更省的形式。
 *    所以只在两种情形替换：
 *    - 两个操作数都是常量：直接折叠成一条 `push-const`，序列从 6 字节降到 2；
 *    - 紧跟着落槽（store-local / init-binding）：体积不变，但下游能拿到事实。
 * 2. **死存储删除**：常量传播把某临时槽位的读全部消掉后，写它的
 *    `store-local` 只需换成等价的 `pop`（栈效应相同），再交给窥孔规则清理。
 *
 * 安全边界：
 * - 只跟踪「不会被嵌套函数改写」的绑定。被闭包捕获的绑定可能随时被 `store-up`
 *   写入，一旦当作常量就会算错。
 * - sloppy 模式下的映射 `arguments` 会把 `arguments[i] = v` 写回参数槽，
 *   因此这类函数里不跟踪形参。
 * - 只传播原始字面量。RegExp 等对象常量带身份，替换会改变 `===` 结果。
 * - 异常处理器入口的常量状态按「全部丢弃」处理：异常可能从块内任意一点抛出，
 *   能证明的只有「什么都不知道」。
 */

import type { BindingId } from "../analysis/binding.js";
import type { Constant } from "../bytecode/container.js";
import { fnNameBindingIds } from "../analysis/binding.js";
import {
  NO_FOLD,
  foldConstantBinary,
  foldConstantUnary,
  isTruthyConstant,
} from "./fold.js";
import { removeUnreachableBlocks, threadJumps } from "./optimizer.js";
import { blockSuccessors } from "./successors.js";
import { loopPlanReads, loopPlanWrites } from "./loop-plan.js";
import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type BinaryOperator,
  type BlockId,
  type FunctionIR,
  type IRInstruction,
  type Terminator,
} from "./nodes.js";

/** 状态：绑定 → 在所有到达路径上都相同的字面量。 */
type Facts = Map<BindingId, Constant>;

/** 只有原始字面量可以安全替换：对象常量带身份，替换会改变 `===` 结果。 */
function safeConstant(value: Constant): Constant | undefined {
  return typeof value === "object" && value !== null ? undefined : value;
}

/** 分析阶段共用的只读空指令数组（rewrite=false 时不会写入）。 */
const SHARED_EMPTY_INSTRUCTIONS: IRInstruction[] = [];

/** 只跟踪临时绑定（永不被捕获）。 */
function isTemp(id: BindingId): boolean {
  return id >= TEMP_BINDING_BASE;
}

/** 进入块时被丢弃的处理器块（异常可能从块内任意点抛出）。 */
function handlerTargets(blocks: readonly BasicBlock[]): Set<BlockId> {
  const out = new Set<BlockId>();
  for (const block of blocks) {
    if (block.handler !== undefined) out.add(block.handler);
    if (block.finallyHandler !== undefined) out.add(block.finallyHandler);
  }
  return out;
}

/** 指令对本地槽位的读写（常量传播与死存储共用）。 */
function slotWrite(instruction: IRInstruction): BindingId | undefined {
  switch (instruction.op) {
    case "store-local":
    case "store-const-local":
    case "init-const-binding":
    case "init-undefined-binding":
      return instruction.binding;
    case "copy-local":
    case "cache-bigint-call":
      return instruction.target;
    case "get-property-const-local":
      return instruction.binding;
    case "get-property-local-const-store":
      return instruction.target;
    case "prop-accum-local":
    case "prop-accum-const-local":
      return instruction.result;
    case "inc-local":
    case "init-fn-name":
    case "refresh-binding":
    case "mark-tdz":
    case "mark-const":
      return instruction.binding;
    case "init-local-binding":
      return instruction.target;
    case "accum-local":
      return instruction.first;
    case "accum-const-local":
      return instruction.binding;
    case "optional-get-property-const":
      return instruction.target;
    case "nullish-select-local":
      return instruction.binding;
    case "accum-local-index-local":
    case "accum-index-loop-step":
    case "accum-local-loop-step":
    case "accum-local-const-loop-step":
    case "accum-const-loop-step":
    case "accum-local-arith-loop-step":
    case "accum-local-mul-const-loop-step":
    case "array-index-accum-loop-step":
      return instruction.target;
    case "inc-cmp-local":
    case "inc-cmp-local-prop-const":
    case "inc-cmp-local-prop-chain-const":
      return instruction.first;
    case "accum-local-mul":
    case "accum-local-mul-const":
      return instruction.target;
    case "loop-plan":
      return instruction.kind === "program" ||
        instruction.kind === "array-for-of-destructure" ||
        instruction.kind === "iterator-for-of-destructure" ||
        instruction.kind === "iterator-fast-for-of-destructure" ||
        instruction.kind === "array-for-of-program" ||
        instruction.kind === "iterator-for-of-program" ||
        instruction.kind === "iterator-fast-for-of-program" ||
        instruction.kind === "for-in"
        ? undefined
        : instruction.target;
    case "array-index-step-branch":
      return instruction.index;
    case "for-in-step":
      return instruction.index;
    case "iterator-step-value":
      return instruction.done;
    case "iterator-init":
      return instruction.iterator;
    default:
      return undefined;
  }
}

/** 该指令是否压入一个编译期已知的常量。 */
function isConstantLoad(
  instruction: IRInstruction | undefined,
  facts: Facts,
): boolean {
  if (instruction === undefined) return false;
  if (instruction.op === "push-const" || instruction.op === "push-undefined") {
    return true;
  }
  return instruction.op === "load-local" && facts.has(instruction.binding);
}

/** 紧跟其后的「把栈顶写入槽位」指令。 */
const SINK_OPS = new Set<IRInstruction["op"]>(["store-local", "init-binding"]);

/** 是否保持栈顶值不变（决定「刚压入的常量」能否继续跟随）。 */
function keepsStackTop(instruction: IRInstruction): boolean {
  // 用 switch 代替 Set.has：这是块内每条指令都要走的热路径，
  // V8 能把紧凑的字符串 case 编译成哈希跳转，省掉一次集合查找调用。
  switch (instruction.op) {
    case "dup":
    case "mark-tdz":
    case "mark-const":
    case "refresh-binding":
    case "prologue-end":
    case "declare-global-var":
    case "declare-global-lex":
    case "init-brand":
    case "check-dispose-error":
    case "super-check-this":
    case "init-const-binding":
    case "init-local-binding":
    case "init-undefined-binding":
      return true;
    default:
      return false;
  }
}

/**
 * 单块内的前向传递：更新事实表，同时产出改写后的指令序列。
 *
 * 改写与事实更新必须走同一遍：块内定义的常量（`const K = 3`）只在
 * 逐条推进的过程里才可见，拿块入口的事实去改写会漏掉它们。
 *
 * `rewrite` 为 false 时只做分析（求不动点阶段用），省掉指令数组的构造。
 */
function transferBlock(
  block: BasicBlock,
  input: Facts,
  trackable: (id: BindingId) => boolean,
  writable: (id: BindingId) => boolean,
  rewrite = false,
): { out: Facts; instructions: IRInstruction[]; changed: boolean } {
  const facts: Facts = new Map(input);
  // 上一条指令压入的常量，只在栈顶未被扰动时继续有效。
  // 拆成两个局部变量而非每次重分配对象——这是块内每条指令都触碰的热路径。
  let pendingKnown = false;
  let pendingValue: Constant | undefined;
  // 已发射指令末尾连续「常量装载」的条数：折叠与替换都以它为前提。
  let constantRun = 0;
  let changed = false;
  // 不动点分析阶段（rewrite=false）从不写这个数组，共享一个空数组免得每次分配。
  const instructions = rewrite ? [] : SHARED_EMPTY_INSTRUCTIONS;
  const source = block.instructions;

  for (let index = 0; index < source.length; index++) {
    const current = source[index]!;
    if (rewrite) {
      // 已融合的 `*-locals` 在后续传播轮次里仍可能两个操作数都是常量：
      // 窥孔融合会先把 `load-local; load-local; binary` 合掉，若只认 `binary`
      // 形态，第一轮融合后就再也折不动了。这里直接折成字面量。
      if (
        current.op === "add-locals" ||
        current.op === "sub-locals" ||
        current.op === "mul-locals" ||
        current.op === "div-locals" ||
        current.op === "mod-locals"
      ) {
        const operator: BinaryOperator =
          current.op === "add-locals"
            ? "+"
            : current.op === "sub-locals"
              ? "-"
              : current.op === "mul-locals"
                ? "*"
                : current.op === "div-locals"
                  ? "/"
                  : "%";
        if (facts.has(current.first) && facts.has(current.second)) {
          const folded = foldConstantBinary(
            operator,
            facts.get(current.first)!,
            facts.get(current.second)!,
          );
          if (folded !== undefined) {
            instructions.push({ op: "push-const", value: folded });
            constantRun = 1;
            pendingKnown = true;
            pendingValue = folded;
            changed = true;
            continue;
          }
        }
      }
      // 两个操作数都已是常量：就地折叠。提前做掉这一步很关键——窥孔融合在
      // `optimizeFunctionIR` 里，而它跑在本 pass 之后；不在这里折，折叠链
      // （`A * B + A + B`）的中间结果就不会变成「已知常量」，后续读取也就
      // 不会被替换，整条链子只能停在第一层。
      if (current.op === "binary" && constantRun >= 2) {
        const right = instructions[instructions.length - 1]!;
        const left = instructions[instructions.length - 2]!;
        if (left.op === "push-const" && right.op === "push-const") {
          const folded = foldConstantBinary(
            current.operator,
            left.value,
            right.value,
          );
          if (folded !== undefined) {
            instructions.length -= 2;
            instructions.push({ op: "push-const", value: folded });
            constantRun = 1;
            pendingKnown = true;
            pendingValue = folded;
            changed = true;
            continue;
          }
        }
      }
      // 一元运算作用在常量装载上：折叠成结果常量，避免再发一条一元指令。
      // `void` 的结果就是 undefined，用 push-undefined 表示以保持 IR 约定。
      if (current.op === "unary" && constantRun >= 1) {
        const operand = instructions[instructions.length - 1]!;
        let folded: Constant | typeof NO_FOLD = NO_FOLD;
        if (operand.op === "push-const") {
          folded = foldConstantUnary(current.operator, operand.value);
        } else if (operand.op === "push-undefined") {
          folded = foldConstantUnary(current.operator, undefined);
        }
        if (folded !== NO_FOLD) {
          instructions.length -= 1;
          if (folded === undefined) {
            instructions.push({ op: "push-undefined" });
          } else {
            instructions.push({ op: "push-const", value: folded });
          }
          constantRun = 1;
          pendingKnown = true;
          pendingValue = folded;
          changed = true;
          continue;
        }
      }
      // 已知常量的读取要不要换成字面量，取决于替换之后能不能省字节：
      //
      // - 换成 `push-const` 本身是 2 字节换 2 字节，但会让窥孔融合失去
      //   `add-locals a b`（3 字节，含两个槽索引），变成 `load-local` +
      //   `add-const`（4 字节）。所以「单边常量」的二元运算**不换**。
      // - 只有当另一个操作数也是常量（能一路折成一条 push-const）、
      //   或紧接一元运算能折叠、或结果立刻落槽（体积不变但下游拿到事实）时才换。
      if (current.op === "load-local" && facts.has(current.binding)) {
        const value = facts.get(current.binding)!;
        const next = source[index + 1];
        const nextNext = source[index + 2];
        const nextNextNext = source[index + 3];
        const worthIt =
          constantRun >= 1 ||
          (isConstantLoad(next, facts) && nextNext?.op === "binary") ||
          (next?.op === "unary" &&
            foldConstantUnary(next.operator, value) !== NO_FOLD) ||
          // 属性链的键：把已知常量键替换成字面量后，优化器能把
          // `load-local obj; push-const k; get-property; push-const k2;
          // get-property` 融成常量键读取并参与属性链融合；保留 `load-local`
          // 会停在动态键路径上。仅限链式读取：`o[k] += v` 等复合赋值依赖
          // `get-property-local-dynamic` 形态做 prop-accum 融合，直接替换会
          // 退化成 `get-property-local-const` 而失去融合。
          (next?.op === "get-property" &&
            nextNext?.op === "push-const" &&
            nextNextNext?.op === "get-property") ||
          (next !== undefined && SINK_OPS.has(next.op));
        if (worthIt) {
          instructions.push({ op: "push-const", value });
          constantRun += 1;
          pendingKnown = true;
          pendingValue = value;
          changed = true;
          continue;
        }
      }
      instructions.push(current);
      constantRun =
        current.op === "push-const" || current.op === "push-undefined"
          ? constantRun + 1
          : 0;
    }

    switch (current.op) {
      case "push-const": {
        const safe = safeConstant(current.value);
        const unknown = safe === undefined && current.value !== undefined;
        pendingKnown = !unknown;
        pendingValue = unknown ? undefined : current.value;
        continue;
      }
      case "push-undefined":
        pendingKnown = true;
        pendingValue = undefined;
        continue;
      // store-local 与 init-binding 都是「弹出栈顶写入槽位」：栈顶若是字面量，
      // 该槽位此后就恒为该值（声明初始化同时清掉 TDZ，不影响取值）。
      case "store-local":
      case "init-binding": {
        const target = current.binding;
        // store-local 对不可变绑定（const / using / NFE 名称）不会生效：
        // 前者运行期抛 TypeError，后者在 sloppy 模式下被静默忽略。此时写入
        // 不改变取值，必须丢弃事实而不是记成新值。init-binding 是合法初始化。
        const effective =
          pendingKnown &&
          trackable(target) &&
          (current.op === "init-binding" || writable(target));
        if (effective) {
          facts.set(target, pendingValue as Constant);
        } else {
          facts.delete(target);
        }
        pendingKnown = false;
        continue;
      }
      case "init-const-binding": {
        const safe = safeConstant(current.value);
        const target = current.binding;
        if (safe !== undefined && trackable(target)) {
          facts.set(target, safe);
        } else {
          facts.delete(target);
        }
        continue;
      }
      case "init-undefined-binding": {
        const target = current.binding;
        if (trackable(target)) {
          facts.set(target, undefined);
        } else {
          facts.delete(target);
        }
        continue;
      }
      case "init-local-binding": {
        const source = facts.get(current.source);
        if (source !== undefined && trackable(current.target)) {
          facts.set(current.target, source);
        } else {
          facts.delete(current.target);
        }
        continue;
      }
      case "store-const-local": {
        const safe = safeConstant(current.value);
        const unknown = safe === undefined && current.value !== undefined;
        const target = current.binding;
        if (!unknown && trackable(target) && writable(target)) {
          facts.set(target, safe as Constant);
        } else {
          facts.delete(target);
        }
        pendingKnown = false;
        continue;
      }
      case "copy-local": {
        const source = facts.get(current.source);
        if (source !== undefined && trackable(current.target)) {
          facts.set(current.target, source);
        } else {
          facts.delete(current.target);
        }
        pendingKnown = false;
        continue;
      }
      // 复合赋值 / 自增：槽位旧值已知且写回合法时，把运算结果常量记回事实表。
      // 运行时对 const / NFE 名称的写回会抛错，不能记成新值；无法折叠时丢弃事实。
      case "accum-const-local":
      case "accum-local": {
        const target =
          current.op === "accum-local" ? current.first : current.binding;
        let folded: Constant | undefined;
        if (facts.has(target) && trackable(target) && writable(target)) {
          const left = facts.get(target)!;
          if (current.op === "accum-const-local") {
            folded = foldConstantBinary(current.operator, left, current.value);
          } else if (facts.has(current.second)) {
            folded = foldConstantBinary(
              current.operator,
              left,
              facts.get(current.second)!,
            );
          }
        }
        if (folded !== undefined) {
          facts.set(target, folded);
        } else {
          facts.delete(target);
        }
        pendingKnown = false;
        continue;
      }
      case "inc-local": {
        const target = current.binding;
        const old = facts.get(target);
        let next: Constant | undefined;
        if (facts.has(target) && trackable(target) && writable(target)) {
          // `++` / `--` 先做 ToNumeric：字符串会被转成数字，不能按 `+` 折叠。
          if (typeof old === "number") {
            next = old + current.delta;
          } else if (typeof old === "bigint") {
            next = old + BigInt(current.delta);
          }
        }
        if (next !== undefined) {
          facts.set(target, next);
        } else {
          facts.delete(target);
        }
        pendingKnown = false;
        continue;
      }
      default: {
        // 其它写入（初始化 / TDZ / 刷新绑定）一律丢弃该绑定的常量事实。
        const target = slotWrite(current);
        // store-local / init-binding / copy-local 已在上面的分支处理。
        if (target !== undefined) facts.delete(target);
        // 循环步超级指令同时改写累加目标和索引，索引也必须丢弃常量事实。
        if (
          current.op === "accum-index-loop-step" ||
          current.op === "accum-local-loop-step" ||
          current.op === "accum-local-const-loop-step" ||
          current.op === "accum-const-loop-step" ||
          current.op === "accum-local-arith-loop-step" ||
          current.op === "accum-local-mul-const-loop-step"
        ) {
          facts.delete(current.index);
        }
        if (current.op === "array-index-accum-loop-step") {
          // 同时改写索引、循环变量与累加目标。
          facts.delete(current.index);
          facts.delete(current.binding);
        }
        if (current.op === "loop-plan") {
          for (const binding of loopPlanWrites(current)) facts.delete(binding);
        }
        // for-in 步进除索引外还会写入命中键槽。
        if (current.op === "for-in-step") {
          facts.delete(current.key);
        }
        // 解构初始化同时写入迭代器槽与 done 槽。
        if (current.op === "iterator-init") {
          facts.delete(current.iterator);
          facts.delete(current.done);
        }
        if (!keepsStackTop(current)) pendingKnown = false;
      }
    }
  }
  return { out: facts, instructions, changed };
}

/** 把两个路径的状态合并：只有取值完全相同的绑定才保留。 */
function meet(a: Facts, b: Facts): Facts {
  const out: Facts = new Map();
  for (const [id, value] of a) {
    if (b.has(id) && Object.is(b.get(id), value)) out.set(id, value);
  }
  return out;
}

function sameFacts(a: Facts, b: Facts): boolean {
  if (a.size !== b.size) return false;
  for (const [id, value] of a) {
    if (!b.has(id) || !Object.is(b.get(id), value)) return false;
  }
  return true;
}

/** 计算各块的入口常量状态（前向不动点）。 */
function blockInputs(
  blocks: readonly BasicBlock[],
  trackable: (id: BindingId) => boolean,
  writable: (id: BindingId) => boolean,
  handlers: ReadonlySet<BlockId>,
): Map<BlockId, Facts> {
  const inputs = new Map<BlockId, Facts>();
  for (const block of blocks) inputs.set(block.id, new Map());

  const preds = new Map<BlockId, BlockId[]>();
  for (const block of blocks) {
    for (const next of blockSuccessors(block)) {
      const list = preds.get(next) ?? [];
      list.push(block.id);
      preds.set(next, list);
    }
  }
  // 尚未算出输出的块（首轮里的回边）不参与合并：把「不知道」当成
  // 「没有信息」参与交集会让整个循环体过早收敛到空集——循环头的回边
  // 首轮必然还没算，于是常量永远进不了循环体。
  const outputs = new Map<BlockId, Facts | undefined>();
  for (const block of blocks) outputs.set(block.id, undefined);

  // 迭代上限兜底：不动点最多需要「块数 × 状态变化」轮，取 4 倍块数足够。
  const limit = blocks.length * 4 + 16;
  for (let round = 0; round < limit; round++) {
    let changed = false;
    for (const block of blocks) {
      const incomingPreds = preds.get(block.id) ?? [];
      let input: Facts;
      if (handlers.has(block.id) || incomingPreds.length === 0) {
        // 处理器入口与入口块：异常可能从任意点抛出，不能假设任何常量。
        input = new Map();
      } else {
        let merged: Facts | undefined;
        for (const pred of incomingPreds) {
          const out = outputs.get(pred);
          if (out === undefined) continue;
          merged = merged === undefined ? out : meet(merged, out);
        }
        input = merged === undefined ? new Map() : merged;
      }
      if (!sameFacts(input, inputs.get(block.id)!)) {
        inputs.set(block.id, input);
        changed = true;
      }
      const out = transferBlock(block, input, trackable, writable).out;
      const previous = outputs.get(block.id);
      if (previous === undefined || !sameFacts(out, previous)) {
        outputs.set(block.id, out);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return inputs;
}

/** 收集仍被读取的临时槽位（用于死存储判定）。 */
function readTemps(blocks: readonly BasicBlock[]): Set<BindingId> {
  const reads = new Set<BindingId>();
  for (const block of blocks) {
    for (const instruction of block.instructions) {
      switch (instruction.op) {
        case "load-local":
        case "load-local-optional":
        case "get-property-local-const":
          if (isTemp(instruction.binding)) reads.add(instruction.binding);
          break;
        case "cache-bigint-call":
          if (isTemp(instruction.binding)) reads.add(instruction.binding);
          if (isTemp(instruction.target)) reads.add(instruction.target);
          break;
        case "set-function-name-key":
          if (isTemp(instruction.key)) reads.add(instruction.key);
          break;
        case "make-method":
          if (
            instruction.nameKey !== undefined &&
            isTemp(instruction.nameKey)
          ) {
            reads.add(instruction.nameKey);
          }
          break;
        case "make-object-method":
          break;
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
          if (isTemp(instruction.first)) reads.add(instruction.first);
          if (isTemp(instruction.second)) reads.add(instruction.second);
          break;
        case "cmp-local-const":
          if (isTemp(instruction.first)) reads.add(instruction.first);
          break;
        case "accum-const-local":
          if (isTemp(instruction.binding)) reads.add(instruction.binding);
          break;
        case "optional-get-property-const":
          if (isTemp(instruction.source)) reads.add(instruction.source);
          break;
        case "nullish-select-local":
          if (isTemp(instruction.binding)) reads.add(instruction.binding);
          break;
        case "get-property-local-dynamic":
          if (isTemp(instruction.target)) reads.add(instruction.target);
          if (isTemp(instruction.key)) reads.add(instruction.key);
          break;
        case "set-property-local":
          for (const binding of [
            instruction.obj,
            instruction.key,
            instruction.value,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "set-property-local-const":
          for (const binding of [instruction.obj, instruction.value]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "set-property-const-local":
          if (isTemp(instruction.obj)) reads.add(instruction.obj);
          break;
        case "prop-accum-local":
          for (const binding of [
            instruction.obj,
            instruction.key,
            instruction.source,
            instruction.result,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "prop-accum-const-local":
          for (const binding of [
            instruction.obj,
            instruction.key,
            instruction.result,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "accum-local-mul":
          for (const binding of [
            instruction.target,
            instruction.first,
            instruction.second,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "accum-local-mul-const":
          for (const binding of [instruction.target, instruction.first]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "accum-up-local":
          if (isTemp(instruction.source)) reads.add(instruction.source);
          break;
        case "iterator-is-fast":
        case "iterator-next-fast-branch":
          if (isTemp(instruction.iterator)) reads.add(instruction.iterator);
          break;
        case "iterator-next-branch":
        case "iterator-next-slow-branch":
          if (isTemp(instruction.iterator)) reads.add(instruction.iterator);
          if (isTemp(instruction.next)) reads.add(instruction.next);
          break;
        case "check-array-iterable":
          if (isTemp(instruction.arr)) reads.add(instruction.arr);
          break;
        case "array-index-step-branch":
          if (isTemp(instruction.arr)) reads.add(instruction.arr);
          if (isTemp(instruction.index)) reads.add(instruction.index);
          break;
        case "for-in-step":
          for (const binding of [
            instruction.obj,
            instruction.keys,
            instruction.index,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "iterator-step-value":
          if (isTemp(instruction.iterator)) reads.add(instruction.iterator);
          break;
        case "iterator-close-if-not-done":
          if (isTemp(instruction.iterator)) reads.add(instruction.iterator);
          if (isTemp(instruction.done)) reads.add(instruction.done);
          break;
        case "accum-local-index-local":
        case "accum-index-loop-step":
          for (const binding of [
            instruction.target,
            instruction.base,
            instruction.index,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "accum-local-loop-step":
          for (const binding of [
            instruction.target,
            instruction.first,
            instruction.index,
            instruction.bound,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "accum-local-const-loop-step":
          for (const binding of [
            instruction.target,
            instruction.first,
            instruction.index,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "accum-const-loop-step":
          for (const binding of [
            instruction.target,
            instruction.index,
            instruction.bound,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "accum-local-arith-loop-step":
          for (const binding of [
            instruction.target,
            instruction.first,
            instruction.index,
            instruction.bound,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "accum-local-mul-const-loop-step":
          for (const binding of [
            instruction.target,
            instruction.index,
            instruction.bound,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "array-index-accum-loop-step":
          for (const binding of [
            instruction.arr,
            instruction.index,
            instruction.binding,
            instruction.target,
          ]) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "loop-plan":
          for (const binding of loopPlanReads(instruction)) {
            if (isTemp(binding)) reads.add(binding);
          }
          break;
        case "copy-local":
        case "init-local-binding":
        case "get-property-local-const-store":
          if (isTemp(instruction.source)) reads.add(instruction.source);
          break;
        default:
          break;
      }
    }
  }
  return reads;
}

/**
 * 保守的读取集合：指令对象上所有非负整数字段都当作可能读取的绑定。
 *
 * 绑定 ID 是数字，常量、计数、位标志也可能是数字——多算读取只会让活跃性
 * 偏大（少删几条死存储），漏算才会错删，因此宁可全部当成读取。唯一例外是
 * `store-local`：它只弹栈写入目标槽位，不读取任何本地绑定。
 */
function conservativeReads(instruction: IRInstruction): BindingId[] {
  if (instruction.op === "store-local") return [];
  const reads: BindingId[] = [];
  const record = instruction as unknown as Record<string, unknown>;
  for (const key in record) {
    if (key === "op") continue;
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      reads.push(value as BindingId);
    }
  }
  return reads;
}

function setsEqual(
  a: ReadonlySet<BindingId>,
  b: ReadonlySet<BindingId>,
): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/**
 * 跨块活跃性分析：返回每个块的 live-out 绑定集合。
 *
 * 后继包含指令级条件跳转与异常处理器边（`blockSuccessors`）。处理器可在
 * 块内任意指令处进入，按块末后继处理会让处理器读到的绑定在整个块内都保持
 * 活跃——保守但安全。
 */
function computeLiveOut(
  blocks: readonly BasicBlock[],
): Map<BlockId, Set<BindingId>> {
  const liveIn = new Map<BlockId, Set<BindingId>>();
  const liveOut = new Map<BlockId, Set<BindingId>>();
  for (const block of blocks) {
    liveIn.set(block.id, new Set());
    liveOut.set(block.id, new Set());
  }
  const limit = blocks.length * 8 + 16;
  for (let round = 0; round < limit; round++) {
    let changed = false;
    for (const block of blocks) {
      const out = new Set<BindingId>();
      for (const next of blockSuccessors(block)) {
        const inNext = liveIn.get(next);
        if (inNext !== undefined) for (const id of inNext) out.add(id);
      }
      const live = new Set(out);
      for (let i = block.instructions.length - 1; i >= 0; i--) {
        const instruction = block.instructions[i]!;
        const written = slotWrite(instruction);
        if (written !== undefined) live.delete(written);
        for (const read of conservativeReads(instruction)) live.add(read);
      }
      const previousOut = liveOut.get(block.id)!;
      const previousIn = liveIn.get(block.id)!;
      if (!setsEqual(out, previousOut) || !setsEqual(live, previousIn)) {
        liveOut.set(block.id, out);
        liveIn.set(block.id, live);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return liveOut;
}

/**
 * 普通局部绑定的死存储删除：`store-local x` 写入的值在所有路径上被覆盖或
 * 函数结束前都不再被读取时，退化为 `pop`（栈效应相同，但省掉 Cell 写入与
 * 写保护检查）。
 *
 * 只处理满足全部条件的写入，任何一条不成立都保留：
 * - 绑定不是临时槽（临时槽仍由 `readTemps` 全局判定）、不被嵌套函数捕获；
 * - 绑定是可写普通绑定（排除 const / NFE 名称绑定，否则删除会吞掉 TypeError）；
 * - 写入时绑定已确定初始化（形参，或同一块内此前有初始化指令），否则删除
 *   会吞掉 TDZ 的 ReferenceError；
 * - 非 sloppy 映射 `arguments` 的形参（写回参数槽对 `arguments[i]` 可见）。
 */
function eliminateDeadLocalStores(
  blocks: readonly BasicBlock[],
  ir: FunctionIR,
  captured: ReadonlySet<BindingId>,
  writable: (id: BindingId) => boolean,
): { blocks: BasicBlock[]; changed: boolean } {
  const liveOut = computeLiveOut(blocks);
  let changed = false;
  const nextBlocks = blocks.map((block) => {
    if (block.instructions.length === 0) return block;
    const initiallyInitialized = new Set<BindingId>(
      ir.mappedArguments ? [] : ir.params,
    );
    const eligible = new Set<IRInstruction>();
    for (const instruction of block.instructions) {
      if (
        instruction.op === "init-binding" ||
        instruction.op === "init-const-binding" ||
        instruction.op === "init-undefined-binding"
      ) {
        initiallyInitialized.add(instruction.binding);
      } else if (instruction.op === "init-local-binding") {
        initiallyInitialized.add(instruction.target);
      } else if (
        instruction.op === "store-local" &&
        initiallyInitialized.has(instruction.binding)
      ) {
        eligible.add(instruction);
      }
    }
    const live = new Set(liveOut.get(block.id)!);
    const rewritten: IRInstruction[] = [];
    let blockChanged = false;
    for (let i = block.instructions.length - 1; i >= 0; i--) {
      const instruction = block.instructions[i]!;
      if (
        instruction.op === "store-local" &&
        !isTemp(instruction.binding) &&
        eligible.has(instruction) &&
        writable(instruction.binding) &&
        !captured.has(instruction.binding) &&
        !live.has(instruction.binding) &&
        (ir.params.includes(instruction.binding) ||
          ir.locals.includes(instruction.binding))
      ) {
        rewritten.push({ op: "pop" });
        blockChanged = true;
        continue;
      }
      const written = slotWrite(instruction);
      if (written !== undefined) live.delete(written);
      for (const read of conservativeReads(instruction)) live.add(read);
      rewritten.push(instruction);
    }
    if (!blockChanged) return block;
    changed = true;
    return { ...block, instructions: rewritten.reverse() };
  });
  return { blocks: nextBlocks, changed };
}

/** 读取一条指令能确定压入的原始常量；对象与未知值不折叠。 */
function constantLoadValue(
  instruction: IRInstruction | undefined,
  facts: Facts,
): { found: true; value: Constant } | { found: false } {
  if (instruction === undefined) return { found: false };
  let value: Constant;
  if (instruction.op === "push-const") {
    value = instruction.value;
  } else if (
    instruction.op === "load-local" &&
    facts.has(instruction.binding)
  ) {
    value = facts.get(instruction.binding)!;
  } else {
    return { found: false };
  }
  // 对象常量（如 RegExp）不参与常量折叠，保持运行期求值。
  if (typeof value === "object" && value !== null) return { found: false };
  return { found: true, value };
}

/**
 * 用块末的常量状态折叠 `branch` 终结符。
 *
 * 只处理两种栈形状：
 * - `X; branch`：X 是 `push-const` 或已知常量的 `load-local`，删掉 X 并把
 *   `branch` 改为直接 `jump`（二者对栈的净效应都是消费一个条件值）。
 * - `X; dup; store-local tmp; branch`（逻辑短路）：条件值是 X 的值；保留
 *   `store-local tmp` 作为结果写入、删掉 `dup`，跳到被选中的目标。
 *
 * `push-undefined` 刻意不折叠：生成器入口的 early-error 守卫靠它保留一个
 * 可达的标记块（见 IRBuilder.compileBody）。
 */
function foldBranchTerminator(
  block: BasicBlock,
  instructions: IRInstruction[],
  endFacts: Facts,
): { instructions: IRInstruction[]; terminator: Terminator; changed: boolean } {
  const terminator = block.terminator;
  if (terminator.op !== "branch") {
    return { instructions, terminator, changed: false };
  }
  const length = instructions.length;
  if (length >= 3) {
    const store = instructions[length - 1]!;
    const dup = instructions[length - 2]!;
    if (store.op === "store-local" && dup.op === "dup") {
      const source = constantLoadValue(instructions[length - 3], endFacts);
      if (source.found) {
        const target = isTruthyConstant(source.value)
          ? terminator.then
          : terminator.else;
        return {
          instructions: [...instructions.slice(0, length - 2), store],
          terminator: { op: "jump", target },
          changed: true,
        };
      }
    }
  }
  const last = constantLoadValue(instructions[length - 1], endFacts);
  if (last.found) {
    const target = isTruthyConstant(last.value)
      ? terminator.then
      : terminator.else;
    return {
      instructions: instructions.slice(0, length - 1),
      terminator: { op: "jump", target },
      changed: true,
    };
  }
  return { instructions, terminator, changed: false };
}

/**
 * 用块末的常量状态折叠比较分支指令（`cmp-branch` / `cmp-local-const`）。
 *
 * 两个操作数都是已知原始常量时，比较结果在编译期即可确定：删掉比较分支指令，
 * 把终结符改成直达真 / 假目标块的 `jump`（比较指令净栈效应为 0）。这让内联
 * 后的常量实参能把 `if (x <= 1)` 之类的分支直接折叠掉。
 */
function foldCompareTerminator(
  terminator: Terminator,
  instructions: IRInstruction[],
  endFacts: Facts,
): { instructions: IRInstruction[]; terminator: Terminator; changed: boolean } {
  if (terminator.op !== "jump") {
    return { instructions, terminator, changed: false };
  }
  const length = instructions.length;
  if (length === 0) {
    return { instructions, terminator, changed: false };
  }
  const last = instructions[length - 1]!;
  if (last.op !== "cmp-branch" && last.op !== "cmp-local-const") {
    return { instructions, terminator, changed: false };
  }
  let left: Constant;
  let right: Constant;
  if (last.op === "cmp-local-const") {
    if (!endFacts.has(last.first)) {
      return { instructions, terminator, changed: false };
    }
    left = endFacts.get(last.first)!;
    right = last.value;
  } else {
    if (!endFacts.has(last.first) || !endFacts.has(last.second)) {
      return { instructions, terminator, changed: false };
    }
    left = endFacts.get(last.first)!;
    right = endFacts.get(last.second)!;
  }
  const folded = foldConstantBinary(last.operator, left, right);
  if (typeof folded !== "boolean") {
    return { instructions, terminator, changed: false };
  }
  return {
    instructions: instructions.slice(0, length - 1),
    terminator: {
      op: "jump",
      target: folded ? terminator.target : last.target,
    },
    changed: true,
  };
}

/**
 * 用常量判别值折叠 `switch-int-table`。
 *
 * 跳转表只在判别值为范围内的整数 Number 时命中（见解释器 SWITCH_INT_TABLE
 * 处理器）；其余值（字符串、bigint、NaN、小数、越界）一律落到 default。
 * 常量判别值来自 `push-const` 或已知常量的 `load-local`，两者都无副作用，
 * 可以连同跳转表一起删掉，把块终结符改成直达目标块的跳转。
 */
function foldSwitchTerminator(
  terminator: Terminator,
  instructions: IRInstruction[],
  endFacts: Facts,
): { instructions: IRInstruction[]; terminator: Terminator; changed: boolean } {
  const length = instructions.length;
  if (length < 2) {
    return { instructions, terminator, changed: false };
  }
  const table = instructions[length - 1]!;
  if (table.op !== "switch-int-table") {
    return { instructions, terminator, changed: false };
  }
  const source = constantLoadValue(instructions[length - 2], endFacts);
  if (!source.found) {
    return { instructions, terminator, changed: false };
  }
  let target = table.defaultTarget;
  const value = source.value;
  if (typeof value === "number" && value >= table.min) {
    const idx = value - table.min;
    if (idx < table.targets.length && idx === (idx | 0)) {
      target = table.targets[idx]!;
    }
  }
  return {
    instructions: instructions.slice(0, length - 2),
    terminator: { op: "jump", target },
    changed: true,
  };
}

/**
 * 对单个函数做常量传播、常量分支折叠与死存储删除。
 *
 * 折叠分支后可能让某些块不再可达；把它们移除后，汇合点前驱变少，原本被死
 * 分支稀释的常量事实会重新成立。因此整个传播 / 折叠 / 裁剪流程迭代到不动点。
 * 指令融合（简化块内形状）仍留给 `optimizeFunctionIR`，避免过早融合阻断常量
 * 读取的替换。
 *
 * @param captured 被嵌套函数捕获的绑定集合；这些绑定不参与传播。
 */
export function propagateConstants(
  ir: FunctionIR,
  captured: ReadonlySet<BindingId>,
): FunctionIR {
  const trackable = (id: BindingId): boolean => {
    if (captured.has(id)) return false;
    // 映射 arguments 会把写入回传给参数槽，参数不参与传播。
    if (ir.mappedArguments && ir.params.includes(id)) return false;
    return true;
  };

  // 不可变绑定：store-local 不会改变其取值（详见 transferBlock 内注释）。
  const immutable = new Set<BindingId>();
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      if (instruction.op === "mark-const") immutable.add(instruction.binding);
    }
  }
  const writable = (id: BindingId): boolean =>
    !immutable.has(id) && !fnNameBindingIds.has(id);

  let current = ir;
  const maxRounds = Math.max(8, Math.min(64, ir.blocks.length + 4));
  for (let round = 0; round < maxRounds; round++) {
    let changed = false;
    const handlers = handlerTargets(current.blocks);
    const inputs = blockInputs(current.blocks, trackable, writable, handlers);

    // 第一遍：折叠常量运算、替换已知常量读取，并折叠常量条件分支。
    let blocks: BasicBlock[] = current.blocks.map((block) => {
      const transferred = transferBlock(
        block,
        inputs.get(block.id)!,
        trackable,
        writable,
        true,
      );
      if (transferred.changed) changed = true;
      const folded = foldBranchTerminator(
        block,
        transferred.instructions,
        transferred.out,
      );
      if (folded.changed) changed = true;
      const compared = foldCompareTerminator(
        folded.terminator,
        folded.instructions,
        transferred.out,
      );
      if (compared.changed) changed = true;
      const switched = foldSwitchTerminator(
        compared.terminator,
        compared.instructions,
        transferred.out,
      );
      if (switched.changed) changed = true;
      return {
        ...block,
        instructions: switched.instructions,
        terminator: switched.terminator,
      };
    });

    // 第二遍：读出全部被读取的临时槽位，剩下的写入退化为 pop。
    const reads = readTemps(blocks);
    blocks = blocks.map((block) => {
      const instructions: IRInstruction[] = [];
      let blockChanged = false;
      for (const instruction of block.instructions) {
        if (instruction.op === "store-local" && isTemp(instruction.binding)) {
          if (!reads.has(instruction.binding)) {
            // store-local 与 pop 的栈效应相同，读被消掉后写入只剩丢弃语义。
            instructions.push({ op: "pop" });
            blockChanged = true;
            continue;
          }
        }
        if (instruction.op === "copy-local" && isTemp(instruction.target)) {
          if (!reads.has(instruction.target)) {
            blockChanged = true;
            continue;
          }
        }
        instructions.push(instruction);
      }
      if (!blockChanged) return block;
      changed = true;
      return { ...block, instructions };
    });

    // 第三遍：普通局部绑定的死存储删除（跨块活跃性，只删确定不再被读取的写入）。
    const dse = eliminateDeadLocalStores(blocks, current, captured, writable);
    if (dse.changed) {
      blocks = dse.blocks;
      changed = true;
    }

    // 控制流整理：线索化跳转并移除不可达块，让下一轮常量事实继续沿单一路径传播。
    const threaded = threadJumps(blocks);
    if (threaded.some((block, index) => block !== blocks[index])) {
      changed = true;
    }
    const reachable = removeUnreachableBlocks(threaded, current.entry);
    if (reachable.length !== threaded.length) changed = true;
    current = { ...current, blocks: reachable };
    if (!changed) break;
  }
  return current;
}
