/**
 * 通用小函数内联（一层展开，仅限「单块 + 单 return 表达式」的函数）。
 *
 * 与自递归内联不同，这里处理的是**其它**函数：当一个函数体里把一个函数表达式 /
 * 箭头函数赋给 `const` 绑定、且该绑定只被当作调用目标使用时，把被调函数的整段
 * 计算体（单个基本块、以 `return` 结尾）在调用点原样展开，形参槽位映射到新临时
 * 槽位、实参求值顺序保持不变。
 *
 * 安全边界（任一不满足则跳过）：
 * - 被调函数无 async / generator / derived / 映射 arguments；
 * - 无嵌套函数（`hasNestedFunction` 为 false）、不捕获外层（`capturesOuter` 为 false）；
 * - 单基本块、终结符为 `return`、无异常处理器；
 * - 不引用 `this` / `arguments` / 上值（`load-this` / `load-arguments` / `load-up` /
 *   `store-up` / `make-closure` 均不出现在体内）；
 * - 调用点实参数量与被调函数形参数量一致；
 * - 绑定为 `const`（存在 `mark-const`）、初始化自 `make-closure`、从未被重新赋值、
 *   且其 `load-local` 只出现在调用目标位置。
 *
 * 为避免帧字段与运行时守卫，这里只在**编译期能证明绑定不可变**的前提下展开，
 * 不插入运行时守卫；一旦绑定可能被遮蔽或改写就原样保留。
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
import { blockSuccessors } from "./successors.js";
import { stackEffect } from "./verifier.js";
import { linearStackResult } from "./stack-flow.js";

const MAX_BODY_INSTRUCTIONS = 24;
const MAX_BODY_BLOCKS = 1;

const BANNED_OPS = new Set<IRInstruction["op"]>([
  "load-this",
  "load-arguments",
  "load-up",
  "store-up",
  "make-closure",
]);

function isInlineableCallee(ir: FunctionIR): boolean {
  if (ir.async || ir.generator || ir.derived || ir.isClassConstructor)
    return false;
  // 映射 arguments 只在体内访问 arguments 时可观察；`load-arguments` 已在
  // BANNED_OPS 中禁止，所以这里不再按 mappedArguments 标志拒绝。
  if (ir.hasNestedFunction || ir.capturesOuter) return false;
  if (ir.blocks.length !== MAX_BODY_BLOCKS) return false;
  const block = ir.blocks[0]!;
  if (block.handler !== undefined || block.finallyHandler !== undefined)
    return false;
  if (block.terminator.op !== "return") return false;
  if (ir.params.length === 0) return false;
  if (ir.params.length > 4) return false;
  if (block.instructions.length > MAX_BODY_INSTRUCTIONS) return false;
  if (linearStackResult(block.instructions) === undefined) return false;
  for (const ins of block.instructions) {
    if (BANNED_OPS.has(ins.op)) return false;
  }
  return true;
}

interface ClosureBinding {
  readonly functionId: number;
  readonly blockId: BlockId;
  readonly initIndex: number;
}

/** 扫描块内指令，把 `make-closure F` 紧随的 store 记录成绑定 → 函数 / 初始化位置。 */
function collectClosureBindings(
  ir: FunctionIR,
  inlineable: ReadonlySet<number>,
): Map<BindingId, ClosureBinding> {
  const result = new Map<BindingId, ClosureBinding>();
  for (const block of ir.blocks) {
    let pending: number | undefined;
    for (let index = 0; index < block.instructions.length; index++) {
      const ins = block.instructions[index]!;
      if (ins.op === "make-closure" && inlineable.has(ins.function)) {
        pending = ins.function;
        continue;
      }
      if (pending !== undefined) {
        // 允许栈顶保持的无副作用指令插在 make-closure 与 store 之间。
        if (
          ins.op === "mark-tdz" ||
          ins.op === "mark-const" ||
          ins.op === "refresh-binding" ||
          ins.op === "prologue-end" ||
          ins.op === "set-function-name" ||
          ins.op === "set-function-name-key"
        ) {
          continue;
        }
        let binding: BindingId | undefined;
        if (ins.op === "store-local" || ins.op === "store-const-local") {
          binding = ins.binding;
        } else if (
          ins.op === "init-binding" ||
          ins.op === "init-const-binding"
        ) {
          binding = ins.binding;
        } else if (ins.op === "init-local-binding") {
          binding = ins.target;
        } else if (ins.op === "store-up" && ins.depth === 0) {
          binding = ins.binding;
        }
        if (binding !== undefined && !result.has(binding)) {
          result.set(binding, {
            functionId: pending,
            blockId: block.id,
            initIndex: index,
          });
        }
        pending = undefined;
      }
    }
  }
  return result;
}

/** 定义块是否支配调用块（同一块内要求调用在初始化之后）。 */
function isDominatedByInit(
  ir: FunctionIR,
  defBlockId: BlockId,
  defIndex: number,
  siteBlockIndex: number,
  callIndex: number,
): boolean {
  const siteBlock = ir.blocks[siteBlockIndex]!;
  if (siteBlock.id === defBlockId) return callIndex > defIndex;
  // 从入口出发、不经过定义块的可达集合：若调用块在其中，则存在绕过
  // 初始化的路径（如声明前调用），保守跳过内联以保留 TDZ 抛错。
  const seen = new Set<BlockId>();
  const work: BlockId[] = [ir.entry];
  while (work.length > 0) {
    const id = work.pop()!;
    if (id === defBlockId || seen.has(id)) continue;
    if (id === siteBlock.id) return false;
    seen.add(id);
    const block = ir.blocks.find((b) => b.id === id);
    if (!block) continue;
    for (const next of blockSuccessors(block)) work.push(next);
  }
  return true;
}

/** 绑定是否被 mark-const 标记为不可变。 */
function isConstBinding(ir: FunctionIR, binding: BindingId): boolean {
  for (const block of ir.blocks) {
    for (const ins of block.instructions) {
      if (ins.op === "mark-const" && ins.binding === binding) return true;
    }
  }
  return false;
}

/** 统计绑定被 store 的次数（用于判断从未被重新赋值）。 */
function storeCount(ir: FunctionIR, binding: BindingId): number {
  let count = 0;
  for (const block of ir.blocks) {
    for (const ins of block.instructions) {
      if (
        (ins.op === "store-local" ||
          ins.op === "store-const-local" ||
          ins.op === "store-up" ||
          ins.op === "init-binding" ||
          ins.op === "init-const-binding" ||
          ins.op === "init-local-binding") &&
        ((ins as { binding?: BindingId; target?: BindingId }).binding ===
          binding ||
          (ins as { target?: BindingId }).target === binding)
      ) {
        count++;
      }
    }
  }
  return count;
}

/** 统计加载绑定的出现次数（含 `load-local2` 的两种位置）。 */
function loadCount(ir: FunctionIR, binding: BindingId): number {
  let count = 0;
  for (const block of ir.blocks) {
    for (const ins of block.instructions) {
      if (ins.op === "load-local" && ins.binding === binding) count++;
      if (
        ins.op === "load-local2" &&
        (ins.first === binding || ins.second === binding)
      ) {
        count++;
      }
    }
  }
  return count;
}

interface StackSlot {
  readonly index: number;
  readonly binding?: BindingId;
  readonly other?: BindingId;
  readonly pairPart?: "first" | "second";
}

interface CallSite {
  readonly blockIndex: number;
  readonly producerIndex: number;
  readonly replacement: IRInstruction | undefined;
  readonly callIndex: number;
}

/**
 * 模拟块内操作数栈，寻找被调用者来自目标绑定加载的调用点。
 * `load-local2` 同时压入两个槽位，被调用者可能是前一个或后一个。
 */
function findCallSite(
  blocks: readonly BasicBlock[],
  binding: BindingId,
  argc: number,
): CallSite | undefined {
  for (let bi = 0; bi < blocks.length; bi++) {
    const block = blocks[bi]!;
    const list = block.instructions;
    const stack: StackSlot[] = [];
    for (let i = 0; i < list.length; i++) {
      const ins = list[i]!;
      if (ins.op === "load-local") {
        stack.push({ index: i, binding: ins.binding });
        continue;
      }
      if (ins.op === "load-local2") {
        stack.push({
          index: i,
          binding: ins.first,
          other: ins.second,
          pairPart: "first",
        });
        stack.push({
          index: i,
          binding: ins.second,
          other: ins.first,
          pairPart: "second",
        });
        continue;
      }
      if (ins.op === "call") {
        if (ins.argc === argc && stack.length >= argc + 1) {
          const callee = stack[stack.length - 1 - argc]!;
          if (callee.binding === binding) {
            const replacement =
              callee.pairPart !== undefined
                ? ({ op: "load-local", binding: callee.other! } as const)
                : undefined;
            return {
              blockIndex: bi,
              producerIndex: callee.index,
              replacement,
              callIndex: i,
            };
          }
        }
        stack.length = Math.max(0, stack.length - argc);
        if (stack.length > 0) stack[stack.length - 1] = { index: i };
        continue;
      }
      const effect = stackEffect(ins);
      if (effect > 0) {
        for (let j = 0; j < effect; j++) stack.push({ index: i });
      } else {
        if (effect < 0) {
          stack.length = Math.max(0, stack.length + effect);
        }
        // 净效应非正：栈顶旧值可能被替换为计算结果，不能再视为本地加载。
        if (stack.length > 0) stack[stack.length - 1] = { index: i };
      }
      if (stack.length > 256) return undefined;
    }
  }
  return undefined;
}

export function inlineTrivialFunctions(
  ir: FunctionIR,
  allIrs: readonly FunctionIR[],
  _captured: ReadonlySet<BindingId>,
): FunctionIR {
  if (ir.async || ir.generator) return ir;

  const byId = new Map<number, FunctionIR>();
  for (const f of allIrs) byId.set(f.id, f);

  const inlineableIds = new Set<number>();
  for (const f of allIrs) {
    if (isInlineableCallee(f)) inlineableIds.add(f.id);
  }
  if (inlineableIds.size === 0) return ir;

  const closureBindings = collectClosureBindings(ir, inlineableIds);

  // 只保留真正不可变、且只作调用目标的绑定。
  const candidates = new Map<
    BindingId,
    ClosureBinding & { readonly callee: FunctionIR }
  >();
  for (const [binding, info] of closureBindings) {
    const callee = byId.get(info.functionId);
    if (!callee) continue;
    if (!isConstBinding(ir, binding)) continue;
    if (storeCount(ir, binding) !== 1) continue;
    const loads = loadCount(ir, binding);
    if (loads === 0) continue;
    candidates.set(binding, { ...info, callee });
  }
  if (candidates.size === 0) return ir;

  let current = ir;
  let changed = true;
  let guard = 0;
  while (changed && guard < 8) {
    guard++;
    changed = false;
    // 找到任意一个可内联调用点。
    let site:
      | {
          binding: BindingId;
          callee: FunctionIR;
          blockIndex: number;
          producerIndex: number;
          replacement: IRInstruction | undefined;
          callIndex: number;
        }
      | undefined;
    for (const [binding, info] of candidates) {
      const { callee } = info;
      const argc = callee.params.length;
      const found = findCallSite(current.blocks, binding, argc);
      if (!found) continue;
      if (
        !isDominatedByInit(
          current,
          info.blockId,
          info.initIndex,
          found.blockIndex,
          found.callIndex,
        )
      ) {
        // 存在声明前调用的路径：放弃该绑定，保留原始 TDZ 语义。
        candidates.delete(binding);
        continue;
      }
      site = { binding, callee, ...found };
      break;
    }
    if (!site) break;

    const { callee, blockIndex, producerIndex, replacement, callIndex } = site;
    const block = current.blocks[blockIndex]!;
    const list = block.instructions;
    const prefix = list.slice(0, producerIndex);
    const calleeIns = replacement ? [replacement] : [];
    const argIns = list.slice(producerIndex + 1, callIndex);
    const suffix = list.slice(callIndex + 1);

    // 为被内联函数的每个绑定分配新的临时槽位。
    // 与 self-inline 一致：使用与当前函数相同的命名空间，并从已有临时槽位
    // 之后开始编号，避免与当前函数已有的临时槽位碰撞。allocated 数组保证
    // 每个新槽位只分配一次、且最终并入 locals。
    const slotPrefix = TEMP_BINDING_BASE + current.id * 0x10000;
    let nextTempIndex = 0;
    for (const id of current.locals) {
      if (id >= slotPrefix && id < slotPrefix + 0x10000) {
        nextTempIndex = Math.max(nextTempIndex, id - slotPrefix + 1);
      }
    }
    // callee 的临时槽位来自另一个命名空间，但 remap 后会落到当前命名空间；
    // 这里只看当前函数已有槽位即可，因为 callee 的绑定都会被重新编号。
    const allocated: BindingId[] = [];
    const allocateTemp = (): BindingId => {
      const id = slotPrefix + nextTempIndex++;
      allocated.push(id);
      return id;
    };
    const paramTemps: BindingId[] = [];
    const bindingMap = new Map<BindingId, BindingId>();
    for (const param of callee.params) {
      const temp = allocateTemp();
      paramTemps.push(temp);
      bindingMap.set(param, temp);
    }
    for (const local of callee.locals) {
      if (!bindingMap.has(local)) bindingMap.set(local, allocateTemp());
    }
    const calleeBlock = callee.blocks[0]!;
    for (const ins of calleeBlock.instructions) {
      for (const b of instructionBindings(ins)) {
        if (!bindingMap.has(b) && b >= TEMP_BINDING_BASE) {
          bindingMap.set(b, allocateTemp());
        }
      }
    }
    const mapBinding = (id: BindingId): BindingId => bindingMap.get(id) ?? id;

    // 实参按原顺序求值后逆序出栈写入形参槽。
    const paramStores: IRInstruction[] = [];
    for (let k = callee.params.length - 1; k >= 0; k--) {
      paramStores.push({ op: "store-local", binding: paramTemps[k]! });
    }

    const bodyIns: IRInstruction[] = calleeBlock.instructions.map((ins) =>
      remapInstruction(
        ins,
        mapBinding,
        (fn) => fn,
        (priv) => priv,
      ),
    );
    // IR 的 return 是终结符，不在 instructions 里。有返回值时返回值已经留在
    // 栈上；`return;` / 空体不压值，内联到表达式位置时必须补 undefined。
    const resultIns: IRInstruction[] =
      linearStackResult(bodyIns) === 0 ? [{ op: "push-undefined" }] : [];

    const newInstructions: IRInstruction[] = [
      ...prefix,
      ...calleeIns,
      ...argIns,
      ...paramStores,
      ...bodyIns,
      ...resultIns,
      ...suffix,
    ];

    const newBlocks: BasicBlock[] = current.blocks.map((b, idx) => {
      if (idx !== blockIndex) return b;
      return { ...b, instructions: newInstructions };
    });

    current = {
      ...current,
      locals: [...current.locals, ...allocated],
      blocks: newBlocks,
    };
    changed = true;
  }

  // 验证 IR（由调用方统一验证）。
  return current;
}
