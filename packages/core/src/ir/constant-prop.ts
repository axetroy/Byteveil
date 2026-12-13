/**
 * 中端数据流优化：跨块常量传播 + 死存储删除。
 *
 * 构建出的 IR 与字节码同构（`push-const` / `load-local` / `binary` 一一对应），
 * 只靠相邻指令的窥孔融合能吃掉的冗余有限。这里补一层前向数据流：
 *
 * 1. **常量传播**：跟踪每个本地槽位在所有路径上是否恒为某个字面量，
 *    `const K = 3; …; x += K` 里的 `load-local K` 直接改成 `push-const 3`，
 *    随后被既有窥孔规则融合成 `binary-const`。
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
import type { Constant } from "../backend/bytecode/container.js";
import { fnNameBindingIds } from "../analysis/binding.js";
import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type BlockId,
  type FunctionIR,
  type IRInstruction,
} from "./nodes.js";

/** 状态：绑定 → 在所有到达路径上都相同的字面量。 */
type Facts = Map<BindingId, Constant>;

/** 这些指令不改变操作数栈顶，可以让「刚压入的常量」继续传递。 */
const STACK_NEUTRAL = new Set<IRInstruction["op"]>([
  "mark-tdz",
  "mark-const",
  "refresh-binding",
  "prologue-end",
  "declare-global-var",
  "declare-global-lex",
  "init-brand",
  "check-dispose-error",
  "super-check-this",
]);

/** 只有原始字面量可以安全替换：对象常量带身份，替换会改变 `===` 结果。 */
function safeConstant(value: Constant): Constant | undefined {
  return typeof value === "object" && value !== null ? undefined : value;
}

/** 只跟踪临时绑定（永不被捕获）。 */
function isTemp(id: BindingId): boolean {
  return id >= TEMP_BINDING_BASE;
}

/** 后继块：正常跳转 + 异常 / finally 处理器。 */
function successors(block: BasicBlock): BlockId[] {
  const out: BlockId[] = [];
  const term = block.terminator;
  if (term.op === "jump") out.push(term.target);
  else if (term.op === "branch") out.push(term.then, term.else);
  if (block.handler !== undefined) out.push(block.handler);
  if (block.finallyHandler !== undefined) out.push(block.finallyHandler);
  return out;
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
      return instruction.binding;
    case "copy-local":
      return instruction.target;
    case "init-fn-name":
    case "refresh-binding":
    case "mark-tdz":
    case "mark-const":
      return instruction.binding;
    default:
      return undefined;
  }
}

/** 是否保持栈顶值不变（决定「刚压入的常量」能否继续跟随）。 */
function keepsStackTop(instruction: IRInstruction): boolean {
  if (instruction.op === "dup") return true;
  return STACK_NEUTRAL.has(instruction.op);
}

/**
 * 单块内的前向传递：更新事实表，并回调「此时的常量事实」。
 *
 * `onLoad` 在每个 `load-local` 处被调用，供改写阶段决定是否替换成字面量。
 */
function transferBlock(
  block: BasicBlock,
  input: Facts,
  trackable: (id: BindingId) => boolean,
  writable: (id: BindingId) => boolean,
  onLoad?: (
    instruction: Extract<IRInstruction, { op: "load-local" }>,
    facts: ReadonlyMap<BindingId, Constant>,
  ) => IRInstruction,
): { out: Facts; instructions: IRInstruction[] } {
  const facts: Facts = new Map(input);
  const instructions: IRInstruction[] = [];
  // 上一条指令压入的常量，只在栈顶未被扰动时继续有效。
  let pending: { known: boolean; value?: Constant } = { known: false };

  for (const instruction of block.instructions) {
    let current = instruction;
    if (instruction.op === "load-local" && onLoad) {
      current = onLoad(instruction, facts);
    }
    instructions.push(current);

    switch (current.op) {
      case "push-const": {
        const safe = safeConstant(current.value);
        pending =
          safe === undefined && current.value !== undefined
            ? { known: false }
            : { known: true, value: current.value };
        continue;
      }
      case "push-undefined":
        pending = { known: true, value: undefined };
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
          pending.known &&
          trackable(target) &&
          (current.op === "init-binding" || writable(target));
        if (effective) {
          facts.set(target, pending.value as Constant);
        } else {
          facts.delete(target);
        }
        pending = { known: false };
        continue;
      }
      case "copy-local": {
        const source = facts.get(current.source);
        if (source !== undefined && trackable(current.target)) {
          facts.set(current.target, source);
        } else {
          facts.delete(current.target);
        }
        pending = { known: false };
        continue;
      }
      default: {
        // 其它写入（初始化 / TDZ / 刷新绑定）一律丢弃该绑定的常量事实。
        const target = slotWrite(current);
        // store-local / init-binding / copy-local 已在上面的分支处理。
        if (target !== undefined) facts.delete(target);
        if (!keepsStackTop(current)) pending = { known: false };
      }
    }
  }
  return { out: facts, instructions };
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
    for (const next of successors(block)) {
      const list = preds.get(next) ?? [];
      list.push(block.id);
      preds.set(next, list);
    }
  }
  const outputs = new Map<BlockId, Facts>();
  for (const block of blocks) outputs.set(block.id, new Map());

  // 迭代上限兜底：不动点最多需要「块数 × 状态变化」轮，取 4 倍块数足够。
  const limit = blocks.length * 4 + 16;
  for (let round = 0; round < limit; round++) {
    let changed = false;
    for (const block of blocks) {
      const incomingPreds = preds.get(block.id) ?? [];
      let input: Facts = new Map();
      if (handlers.has(block.id) || incomingPreds.length === 0) {
        // 处理器入口与孤立块：异常可能从任意点抛出，不能假设任何常量。
        input = new Map();
      } else {
        input = new Map(outputs.get(incomingPreds[0]!) ?? []);
        for (let i = 1; i < incomingPreds.length; i++) {
          input = meet(input, outputs.get(incomingPreds[i]!) ?? new Map());
        }
      }
      if (!sameFacts(input, inputs.get(block.id)!)) {
        inputs.set(block.id, input);
        changed = true;
      }
      const out = transferBlock(block, input, trackable, writable).out;
      if (!sameFacts(out, outputs.get(block.id)!)) {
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
          if (isTemp(instruction.binding)) reads.add(instruction.binding);
          break;
        case "load-local2":
        case "add-locals":
        case "sub-locals":
        case "mul-locals":
          if (isTemp(instruction.first)) reads.add(instruction.first);
          if (isTemp(instruction.second)) reads.add(instruction.second);
          break;
        case "copy-local":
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
 * 对单个函数做常量传播与死存储删除。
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

  const handlers = handlerTargets(ir.blocks);
  const inputs = blockInputs(ir.blocks, trackable, writable, handlers);

  // 第一遍：把可证明为常量的读取替换成字面量。
  let blocks: BasicBlock[] = ir.blocks.map((block) => {
    const { instructions } = transferBlock(
      block,
      inputs.get(block.id)!,
      trackable,
      writable,
      (instruction, facts) =>
        facts.has(instruction.binding)
          ? { op: "push-const", value: facts.get(instruction.binding)! }
          : instruction,
    );
    return { ...block, instructions };
  });

  // 第二遍：读出全部被读取的临时槽位，剩下的写入退化为 pop。
  const reads = readTemps(blocks);
  blocks = blocks.map((block) => {
    const instructions: IRInstruction[] = [];
    for (const instruction of block.instructions) {
      if (instruction.op === "store-local" && isTemp(instruction.binding)) {
        if (!reads.has(instruction.binding)) {
          // store-local 与 pop 的栈效应相同，读被消掉后写入只剩丢弃语义。
          instructions.push({ op: "pop" });
          continue;
        }
      }
      if (instruction.op === "copy-local" && isTemp(instruction.target)) {
        if (!reads.has(instruction.target)) continue;
      }
      instructions.push(instruction);
    }
    return { ...block, instructions };
  });

  return { ...ir, blocks };
}
