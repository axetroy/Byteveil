/**
 * 自递归小函数内联（一层展开 + 常量实参特化）。
 *
 * 对模块入口函数（id 0，名字即入口名）体内的直接自调用：
 * - 调用点保留「解析被调用者 → 参数求值」的求值顺序，仅插入一条
 *   `guard-self-callee`：被调用者仍是模块入口函数句柄时走内联路径，否则
 *   走原始普通调用路径（全局词法遮蔽 / 重新赋值时语义不变）；
 * - 内联路径把当前函数体复制一份（绑定重映射到新的临时槽），返回值写入
 *   结果临时槽后跳到调用点之后继续执行；
 * - 实参全是字面量常量时用 `store-const-local` 初始化形参槽，后续常量传播
 *   与比较分支折叠可把被调函数内的常量分支直接折叠掉。
 *
 * 只处理无闭包 / 无 this / 无 arguments / 无 try / 无 TDZ 与 const 标记的小
 * 函数，避免跨作用域绑定与异常处理器重映射的语义风险。
 */

import type { BindingId } from "../analysis/binding.js";
import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type BlockId,
  type FunctionIR,
  type IRInstruction,
} from "./nodes.js";
import { instructionBindings, remapInstruction } from "./relocate.js";
import { stackEffect } from "./verifier.js";

/** 可内联函数体允许出现的 IR 指令（保守白名单）。 */
const ALLOWED_OPS = new Set<IRInstruction["op"]>([
  "push-const",
  "push-undefined",
  "load-local",
  "load-local2",
  "store-local",
  "store-const-local",
  "init-binding",
  "init-const-binding",
  "init-undefined-binding",
  "init-local-binding",
  "mark-tdz",
  "mark-const",
  "copy-local",
  "dup",
  "pop",
  "inc-local",
  "accum-local",
  "accum-const-local",
  "accum-local-mul",
  "accum-local-mul-const",
  "accum-local-index-local",
  "binary",
  "binary-const",
  "add-locals",
  "sub-locals",
  "mul-locals",
  "div-locals",
  "mod-locals",
  "unary",
  "nullish-select",
  "to-numeric",
  "cmp-branch",
  "cmp-local-const",
  "cmp-local-prop-const",
  "cmp-local-prop-chain-const",
  "inc-cmp-local",
  "inc-cmp-local-prop-const",
  "inc-cmp-local-prop-chain-const",
  "get-property",
  "get-property-const",
  "get-property-local-const",
  "get-property-const-local",
  "get-property-local-const-store",
  "optional-get-property-const",
  "nullish-select-local",
  "get-property-local-dynamic",
  "set-property",
  "set-property-local",
  "set-property-local-const",
  "set-property-const-local",
  "prop-accum-local",
  "prop-accum-const-local",
  "load-global",
  "call",
  "loop-plan",
  "guard-self-callee",
]);

/** 条件跳转类指令：`target` 字段是块编号而非绑定。 */
const TARGET_OPS = new Set<string>([
  "cmp-branch",
  "cmp-local-prop-const",
  "cmp-local-const",
  "inc-cmp-local",
  "inc-cmp-local-prop-const",
  "inc-cmp-local-prop-chain-const",
  "cmp-local-prop-chain-const",
  "for-in-step",
  "iterator-next-fast-branch",
  "iterator-next-slow-branch",
  "iterator-next-branch",
  "array-index-step-branch",
]);

/** 循环步指令：`loop` 字段是回边块编号。 */
const LOOP_OPS = new Set<string>([
  "accum-index-loop-step",
  "accum-local-loop-step",
  "accum-local-const-loop-step",
  "accum-const-loop-step",
  "accum-local-arith-loop-step",
  "accum-local-mul-const-loop-step",
  "array-index-accum-loop-step",
]);

/**
 * 重写指令内的块跳转目标到克隆后的块。
 *
 * `remapInstruction` 只搬绑定 / 函数 / 私有名，块编号是函数内的，克隆函数体时
 * 必须另行映射，否则克隆体会跳回原函数体的块，造成栈深失衡。
 */
function remapInstructionBlocks(
  instruction: IRInstruction,
  map: (id: BlockId) => BlockId,
): IRInstruction {
  const raw = instruction as unknown as Record<string, unknown>;
  if (TARGET_OPS.has(instruction.op) && typeof raw.target === "number") {
    return {
      ...raw,
      target: map(raw.target as BlockId),
    } as unknown as IRInstruction;
  }
  if (LOOP_OPS.has(instruction.op) && typeof raw.loop === "number") {
    return {
      ...raw,
      loop: map(raw.loop as BlockId),
    } as unknown as IRInstruction;
  }
  if (instruction.op === "switch-int-table") {
    return {
      ...instruction,
      targets: instruction.targets.map(map),
      defaultTarget: map(instruction.defaultTarget),
    };
  }
  return instruction;
}

const MAX_BLOCKS = 12;
const MAX_INSTRUCTIONS = 64;
const MAX_INLINE_SITES = 6;
/** 单调用点（线性递归）允许沿克隆体继续展开的层数。 */
const MAX_CHAIN_INLINE_SITES = 6;
/** 内联后块数上限：允许在克隆体内继续展开，但避免指数级代码膨胀。 */
const MAX_TOTAL_BLOCKS = 40;

/** 在块内寻找第一个可直接内联的自调用点（被调用者与调用在同一块内）。 */
function findSelfCallSite(
  blocks: readonly BasicBlock[],
  name: string,
  argc: number,
  skip: ReadonlySet<BlockId>,
): { blockIndex: number; loadIndex: number; callIndex: number } | undefined {
  for (let bi = 0; bi < blocks.length; bi++) {
    const block = blocks[bi]!;
    if (skip.has(block.id)) continue;
    const list = block.instructions;
    for (let i = 0; i < list.length; i++) {
      const callee = list[i]!;
      if (callee.op !== "load-global" || callee.name !== name) continue;
      let depth = 1;
      for (let j = i + 1; j < list.length; j++) {
        const cur = list[j]!;
        if (cur.op === "call") {
          if (
            cur.undefThis === true &&
            cur.argc === argc &&
            depth === argc + 1
          ) {
            return { blockIndex: bi, loadIndex: i, callIndex: j };
          }
          break;
        }
        depth += stackEffect(cur);
        if (depth < 0 || depth > 64) break;
      }
    }
  }
  return undefined;
}

/**
 * 计算每个 `return` 终结符处的操作数栈深度，只用于判断返回值是否需要补齐。
 * 自内联函数禁用了异常处理器，这里按普通控制流做最大深度传播，与验证器一致。
 */
function computeReturnDepths(
  blocks: readonly BasicBlock[],
  entry: BlockId,
): Map<BlockId, number> | undefined {
  const byId = new Map(blocks.map((b) => [b.id, b] as const));
  const entryDepth = new Map<BlockId, number>([[entry, 0]]);
  const queue: BlockId[] = [entry];
  const queued = new Set<BlockId>([entry]);
  const returns = new Map<BlockId, number>();
  const propagate = (target: BlockId, depth: number): void => {
    const current = entryDepth.get(target);
    if (current === undefined || depth > current) {
      entryDepth.set(target, depth);
      if (!queued.has(target)) {
        queued.add(target);
        queue.push(target);
      }
    }
  };
  let steps = 0;
  while (queue.length > 0) {
    if (++steps > 8192) return undefined;
    const id = queue.shift()!;
    queued.delete(id);
    const block = byId.get(id);
    if (!block) return undefined;
    let depth = entryDepth.get(id)!;
    for (const ins of block.instructions) {
      depth += stackEffect(ins);
      if (depth < 0 || depth > 256) return undefined;
    }
    const last = block.instructions[block.instructions.length - 1];
    if (last) {
      const op = last.op;
      if (
        op === "cmp-branch" ||
        op === "cmp-local-prop-const" ||
        op === "cmp-local-prop-chain-const" ||
        op === "cmp-local-const" ||
        op === "inc-cmp-local" ||
        op === "inc-cmp-local-prop-const" ||
        op === "inc-cmp-local-prop-chain-const" ||
        op === "iterator-next-branch" ||
        op === "iterator-next-fast-branch" ||
        op === "iterator-next-slow-branch" ||
        op === "array-index-step-branch" ||
        op === "for-in-step"
      ) {
        propagate((last as { target: BlockId }).target, depth);
      } else if (op === "switch-int-table") {
        for (const t of (last as { targets: readonly BlockId[] }).targets) {
          propagate(t, depth);
        }
        propagate((last as { defaultTarget: BlockId }).defaultTarget, depth);
      } else if (op === "array-index-accum-loop-step") {
        propagate((last as { loop: BlockId }).loop, depth - 1);
      } else if (
        op === "accum-index-loop-step" ||
        op === "accum-local-loop-step" ||
        op === "accum-local-const-loop-step" ||
        op === "accum-const-loop-step" ||
        op === "accum-local-arith-loop-step" ||
        op === "accum-local-mul-const-loop-step"
      ) {
        propagate((last as { loop: BlockId }).loop, depth);
      }
    }
    const term = block.terminator;
    switch (term.op) {
      case "jump":
        propagate(term.target, depth);
        break;
      case "branch":
        if (depth < 1) return undefined;
        propagate(term.then, depth - 1);
        propagate(term.else, depth - 1);
        break;
      case "return":
        returns.set(id, depth);
        break;
      case "throw":
      case "unreachable":
        break;
    }
  }
  return returns;
}

/**
 * 对入口函数体内的小函数直接自调用做一层内联。不满足条件时原样返回。
 */
export function inlineSelfCalls(ir: FunctionIR): FunctionIR {
  if (ir.id !== 0 || ir.name === undefined || ir.nfe) return ir;
  if (
    ir.async ||
    ir.generator ||
    ir.arrow ||
    ir.derived ||
    ir.isClassConstructor ||
    ir.hasNestedFunction ||
    ir.capturesOuter
  ) {
    return ir;
  }
  if (ir.params.length === 0 || ir.blocks.length > MAX_BLOCKS) return ir;
  let totalInstructions = 0;
  for (const block of ir.blocks) {
    if (block.handler !== undefined || block.finallyHandler !== undefined) {
      return ir;
    }
    for (const ins of block.instructions) {
      if (!ALLOWED_OPS.has(ins.op)) return ir;
      totalInstructions++;
      if (totalInstructions > MAX_INSTRUCTIONS) return ir;
    }
  }
  const paramSet = new Set(ir.params);
  const localSet = new Set(ir.locals);
  for (const block of ir.blocks) {
    for (const ins of block.instructions) {
      for (const binding of instructionBindings(ins)) {
        if (
          !paramSet.has(binding) &&
          !localSet.has(binding) &&
          binding < TEMP_BINDING_BASE
        ) {
          return ir;
        }
      }
    }
  }
  const argc = ir.params.length;
  const originalBlocks = ir.blocks;
  const returnDepths = computeReturnDepths(originalBlocks, ir.entry);
  if (!returnDepths) return ir;
  for (const block of originalBlocks) {
    if (block.terminator.op !== "return") continue;
    const depth = returnDepths.get(block.id);
    if (depth === undefined || depth > 1) return ir;
  }
  if (
    findSelfCallSite(originalBlocks, ir.name, argc, new Set()) === undefined
  ) {
    return ir;
  }
  // 单调用点（线性递归）可以沿克隆体继续展开多层，分支递归只展开一层，
  // 避免代码体积与指令缓存开销盖过省下的帧创建成本。
  let selfCallSites = 0;
  for (const block of originalBlocks) {
    for (const ins of block.instructions) {
      if (ins.op === "load-global" && ins.name === ir.name) selfCallSites++;
    }
  }
  const chainInline = selfCallSites === 1;
  const maxSites = chainInline ? MAX_CHAIN_INLINE_SITES : MAX_INLINE_SITES;

  const prefix = TEMP_BINDING_BASE + ir.id * 0x10000;
  let nextTempIndex = 0;
  for (const id of ir.locals) {
    if (id >= prefix && id < prefix + 0x10000) {
      nextTempIndex = Math.max(nextTempIndex, id - prefix + 1);
    }
  }
  const allocated: BindingId[] = [];
  const allocateTemp = (): BindingId => {
    const id = prefix + nextTempIndex++;
    allocated.push(id);
    return id;
  };
  let nextBlockId =
    ir.blocks.reduce((max, b) => (b.id > max ? b.id : max), -1) + 1;
  let blocks = [...ir.blocks];
  const skip = new Set<BlockId>();
  let inlined = 0;

  for (let iteration = 0; iteration < maxSites; iteration++) {
    if (blocks.length >= MAX_TOTAL_BLOCKS) break;
    const site = findSelfCallSite(blocks, ir.name, argc, skip);
    if (!site) break;
    const block = blocks[site.blockIndex]!;
    const list = block.instructions;
    const callee = list[site.loadIndex]!;
    const prefixIns = list.slice(0, site.loadIndex);
    const argIns = list.slice(site.loadIndex + 1, site.callIndex);
    const suffix = list.slice(site.callIndex + 1);

    // 为被内联函数体的每个绑定分配新的临时槽位。
    const paramTemps: BindingId[] = [];
    const bindingMap = new Map<BindingId, BindingId>();
    for (const param of ir.params) {
      const temp = allocateTemp();
      paramTemps.push(temp);
      bindingMap.set(param, temp);
    }
    for (const local of ir.locals) {
      if (!bindingMap.has(local)) bindingMap.set(local, allocateTemp());
    }
    for (const original of originalBlocks) {
      for (const ins of original.instructions) {
        for (const binding of instructionBindings(ins)) {
          if (!bindingMap.has(binding) && binding >= TEMP_BINDING_BASE) {
            bindingMap.set(binding, allocateTemp());
          }
        }
      }
    }
    const mapBinding = (id: BindingId): BindingId => bindingMap.get(id) ?? id;
    const resultTemp = allocateTemp();
    const continuationId = nextBlockId++;
    const inlineArgsId = nextBlockId++;
    const slowArgsId = nextBlockId++;
    const cloneMap = new Map<BlockId, BlockId>();
    for (const original of originalBlocks) {
      cloneMap.set(original.id, nextBlockId++);
    }
    const cloneBlocks: BasicBlock[] = [];
    for (const original of originalBlocks) {
      const instructions = original.instructions.map((ins) =>
        remapInstructionBlocks(
          remapInstruction(
            ins,
            mapBinding,
            (fn) => fn,
            (priv) => priv,
          ),
          (id) => cloneMap.get(id) ?? id,
        ),
      );
      let terminator = original.terminator;
      if (terminator.op === "jump") {
        terminator = {
          op: "jump",
          target: cloneMap.get(terminator.target) ?? terminator.target,
        };
      } else if (terminator.op === "branch") {
        terminator = {
          op: "branch",
          then: cloneMap.get(terminator.then) ?? terminator.then,
          else: cloneMap.get(terminator.else) ?? terminator.else,
        };
      } else if (terminator.op === "return") {
        // 被内联体的 return：栈顶返回值写入结果槽后跳到调用点续块。
        // `return;` / 隐式结束不压值，先补 undefined 保持栈平衡。
        if ((returnDepths.get(original.id) ?? 0) === 0) {
          instructions.push({ op: "push-undefined" });
        }
        instructions.push({ op: "store-local", binding: resultTemp });
        terminator = { op: "jump", target: continuationId };
      }
      cloneBlocks.push({
        id: cloneMap.get(original.id)!,
        instructions,
        terminator,
      });
    }
    const cloneEntry = cloneMap.get(ir.entry)!;
    // 内联路径：常量实参直接写常量槽，其余实参按原顺序求值后逆序出栈。
    const allConstantArgs =
      argIns.length === argc && argIns.every((ins) => ins.op === "push-const");
    const inlineArgs: IRInstruction[] = [];
    if (allConstantArgs) {
      for (let k = argc - 1; k >= 0; k--) {
        const ins = argIns[k]!;
        if (ins.op !== "push-const") throw new Error("unreachable");
        inlineArgs.push({
          op: "store-const-local",
          binding: paramTemps[k]!,
          value: ins.value,
        });
      }
    } else {
      inlineArgs.push(...argIns);
      for (let k = argc - 1; k >= 0; k--) {
        inlineArgs.push({ op: "store-local", binding: paramTemps[k]! });
      }
    }
    inlineArgs.push({ op: "pop" });

    const slowArgs: IRInstruction[] = [
      ...argIns,
      { op: "call", argc, undefThis: true },
      { op: "store-local", binding: resultTemp },
    ];
    const continuation: IRInstruction[] = [
      { op: "load-local", binding: resultTemp },
      ...suffix,
    ];

    // 原块改为：前缀 + 被调用者 + 守卫，条件分支走内联 / 普通调用两条路径。
    const guardedBlock: BasicBlock = {
      ...block,
      instructions: [...prefixIns, callee, { op: "guard-self-callee" }],
      terminator: { op: "branch", then: inlineArgsId, else: slowArgsId },
    };
    const newBlocks: BasicBlock[] = [
      {
        id: inlineArgsId,
        instructions: inlineArgs,
        terminator: { op: "jump", target: cloneEntry },
      },
      {
        id: slowArgsId,
        instructions: slowArgs,
        terminator: { op: "jump", target: continuationId },
      },
      {
        id: continuationId,
        instructions: continuation,
        terminator: block.terminator,
      },
      ...cloneBlocks,
    ];
    blocks = [
      ...blocks.slice(0, site.blockIndex),
      guardedBlock,
      ...blocks.slice(site.blockIndex + 1),
      ...newBlocks,
    ];
    if (!chainInline) {
      for (const cloned of cloneBlocks) skip.add(cloned.id);
    }
    inlined++;
  }

  if (inlined === 0) return ir;
  return {
    ...ir,
    locals: [...ir.locals, ...allocated],
    blocks,
  };
}

/**
 * 尾递归消除：把尾位置的直接自调用转换为跳回入口块的循环，避免每层递归
 * 创建新帧。仅在入口块简单（无闭包 / 类 / 调用 / 异常处理器）且所有自调用
 * 都处于尾位置时生效；无法证明安全的形状原样保留。
 */
export function eliminateTailSelfCalls(ir: FunctionIR): FunctionIR {
  if (ir.id !== 0 || ir.name === undefined || ir.nfe) return ir;
  if (
    ir.async ||
    ir.generator ||
    ir.arrow ||
    ir.derived ||
    ir.isClassConstructor ||
    ir.hasNestedFunction ||
    ir.capturesOuter
  ) {
    return ir;
  }
  if (ir.params.length === 0 || ir.blocks.length > MAX_BLOCKS) return ir;
  const argc = ir.params.length;
  let totalInstructions = 0;
  for (const block of ir.blocks) {
    if (block.handler !== undefined || block.finallyHandler !== undefined) {
      return ir;
    }
    for (const ins of block.instructions) {
      if (!ALLOWED_OPS.has(ins.op)) return ir;
      totalInstructions++;
      if (totalInstructions > MAX_INSTRUCTIONS) return ir;
    }
  }
  const paramSet = new Set(ir.params);
  const localSet = new Set(ir.locals);
  for (const block of ir.blocks) {
    for (const ins of block.instructions) {
      for (const binding of instructionBindings(ins)) {
        if (
          !paramSet.has(binding) &&
          !localSet.has(binding) &&
          binding < TEMP_BINDING_BASE
        ) {
          return ir;
        }
      }
    }
  }
  const entryBlock = ir.blocks.find((b) => b.id === ir.entry);
  if (!entryBlock) return ir;
  // 入口块必须简单，避免跳回时重跑闭包 / 类 / 调用等副作用。
  for (const ins of entryBlock.instructions) {
    if (
      ins.op === "call" ||
      ins.op === "construct" ||
      ins.op === "make-closure" ||
      ins.op === "make-class" ||
      ins.op === "make-method" ||
      ins.op === "make-object" ||
      ins.op === "make-array"
    ) {
      return ir;
    }
  }
  // 入口块必须以跳转/分支/返回结束，且无自调用（避免把递归入口本身转成循环时死循环）。
  // 收集尾位置自调用点。
  type Site = { blockIndex: number };
  const sites: Site[] = [];
  for (let bi = 0; bi < ir.blocks.length; bi++) {
    const block = ir.blocks[bi]!;
    if (block.terminator.op !== "return") continue;
    const list = block.instructions;
    if (list.length === 0) continue;
    const last = list[list.length - 1]!;
    if (last.op !== "call") continue;
    if (last.argc !== argc || last.undefThis !== true) continue;
    // 向前找到 load-global name，中间为实参求值。
    let loadIndex = -1;
    for (let i = list.length - 2; i >= 0; i--) {
      const cur = list[i]!;
      if (cur.op === "load-global" && cur.name === ir.name) {
        loadIndex = i;
        break;
      }
    }
    if (loadIndex < 0) continue;
    // 实参求值区间不得含自调用。
    const argIns = list.slice(loadIndex + 1, list.length - 1);
    let hasSelf = false;
    for (const ins of argIns) {
      if (ins.op === "load-global" && ins.name === ir.name) hasSelf = true;
    }
    if (hasSelf) continue;
    sites.push({ blockIndex: bi });
  }
  if (sites.length === 0) return ir;

  const prefix = TEMP_BINDING_BASE + ir.id * 0x10000 + 0x8000;
  let nextTempIndex = 0;
  for (const id of ir.locals) {
    if (id >= prefix && id < prefix + 0x10000) {
      nextTempIndex = Math.max(nextTempIndex, id - prefix + 1);
    }
  }
  const allocated: BindingId[] = [];
  const allocateTemp = (): BindingId => {
    const id = prefix + nextTempIndex++;
    allocated.push(id);
    return id;
  };

  const paramTemps: BindingId[] = [];
  for (let k = 0; k < argc; k++) paramTemps.push(allocateTemp());

  let nextBlockId =
    ir.blocks.reduce((max, b) => (b.id > max ? b.id : max), -1) + 1;
  let blocks = [...ir.blocks];
  let changedAny = false;
  // 处理时从后向前，避免索引漂移。
  const indices = sites.map((s) => s.blockIndex).sort((a, b) => b - a);
  for (const bi of indices) {
    const block = blocks[bi]!;
    const list = block.instructions;
    // 找 load-global
    let loadIndex = -1;
    for (let i = list.length - 2; i >= 0; i--) {
      const cur = list[i]!;
      if (cur.op === "load-global" && cur.name === ir.name) {
        loadIndex = i;
        break;
      }
    }
    if (loadIndex < 0) continue;
    const argIns = list.slice(loadIndex + 1, list.length - 1);
    const prefixIns = list.slice(0, loadIndex);
    const callee = list[loadIndex]!;

    const inlineArgsId = nextBlockId++;
    const slowArgsId = nextBlockId++;
    // 守卫块：保留「解析被调用者 → 守卫」，被调用者仍是自身时走循环路径，
    // 否则走原始普通调用路径（全局词法遮蔽 / 重新赋值时语义不变）。
    const guardedBlock: BasicBlock = {
      ...block,
      instructions: [...prefixIns, callee, { op: "guard-self-callee" }],
      terminator: { op: "branch", then: inlineArgsId, else: slowArgsId },
    };
    const inlineArgs: IRInstruction[] = [...argIns];
    for (let k = argc - 1; k >= 0; k--) {
      inlineArgs.push({ op: "store-local", binding: paramTemps[k]! });
    }
    for (let k = 0; k < argc; k++) {
      inlineArgs.push({
        op: "copy-local",
        source: paramTemps[k]!,
        target: ir.params[k]!,
      });
    }
    // 弹出守卫块留下的被调用者。
    inlineArgs.push({ op: "pop" });
    const inlineBlock: BasicBlock = {
      id: inlineArgsId,
      instructions: inlineArgs,
      terminator: { op: "jump", target: ir.entry },
    };
    const slowBlock: BasicBlock = {
      id: slowArgsId,
      instructions: [...argIns, { op: "call", argc, undefThis: true }],
      terminator: { op: "return" },
    };
    blocks = [
      ...blocks.slice(0, bi),
      guardedBlock,
      ...blocks.slice(bi + 1),
      inlineBlock,
      slowBlock,
    ];
    changedAny = true;
  }

  if (!changedAny) return ir;
  return {
    ...ir,
    locals: [...ir.locals, ...allocated],
    blocks,
  };
}
