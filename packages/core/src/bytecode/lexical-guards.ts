/**
 * 词法绑定（let / const）的保护检查静态化判定（编译期）。
 *
 * 默认规则是「函数里出现任何 mark-tdz / mark-const / refresh-binding 就不算
 * 无保护函数」，这会把绝大多数带 let 的循环挡在 PLAIN 指令与平坦帧之外。
 * 这里用一个保守的 must-initialized 数据流证明：所有词法绑定在每次读取 /
 * 写入前都已被初始化，且 const 绑定不存在初始化之外的写入。证明通过时可以
 * 把该函数视为 constFree + tdzFree（flag 256 / 512）。
 *
 * 任何拿不准的形态（异常处理器、refresh-binding、NFE 名绑定、using、嵌套
 * 函数、async / generator / 派生构造器）都直接放弃证明，回退到受保护路径。
 * 这是纯优化判定：返回 false 不影响语义。
 */

import type { BindingId } from "../analysis/binding.js";
import type { BasicBlock, FunctionIR, IRInstruction } from "../ir/nodes.js";
import { slotAccess } from "../ir/slots.js";
import { controlSuccessors } from "../ir/successors.js";

/** 声明初始化指令：写入槽位并标记为已初始化（不是普通写入）。 */
function initTarget(instruction: IRInstruction): BindingId | undefined {
  switch (instruction.op) {
    case "init-binding":
    case "init-const-binding":
    case "init-undefined-binding":
      return instruction.binding;
    case "init-local-binding":
      return instruction.target;
    default:
      return undefined;
  }
}

/**
 * 证明本函数的词法绑定保护检查（TDZ 读 / const 写 / 未初始化写）全部不可达。
 *
 * 返回 true 表示运行时即使完全不设置 Cell 的保护位、不检查 initialized /
 * constant，也不会改变任何可观察行为（包括抛错）。
 */
export function lexicalGuardsRemovable(
  ir: FunctionIR,
  nestedCapturesOuter = true,
): boolean {
  if (
    ir.async ||
    ir.generator ||
    ir.derived ||
    (ir.hasNestedFunction && nestedCapturesOuter)
  ) {
    return false;
  }
  // 异常处理器可能在块内任意指令处进入（包括初始化之前），需要更细粒度的
  // 异常边建模，这里直接保守放弃。
  const blockById = new Map<number, BasicBlock>();
  for (const block of ir.blocks) {
    if (block.handler !== undefined || block.finallyHandler !== undefined) {
      return false;
    }
    blockById.set(block.id, block);
  }
  const protectedIds = new Set<BindingId>();
  const constIds = new Set<BindingId>();
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      switch (instruction.op) {
        case "mark-tdz":
          protectedIds.add(instruction.binding);
          break;
        case "mark-const":
          protectedIds.add(instruction.binding);
          constIds.add(instruction.binding);
          break;
        case "refresh-binding":
        case "init-fn-name":
        case "using":
          return false;
        default:
          break;
      }
    }
  }
  if (protectedIds.size === 0) return true;

  // 所有块必须可达（不可达块不参与运行，但保守起见直接放弃证明）。
  const successors = new Map<number, number[]>();
  for (const block of ir.blocks) {
    successors.set(
      block.id,
      controlSuccessors(block).filter((id) => blockById.has(id)),
    );
  }
  const reachable = new Set<number>();
  const pending = [ir.entry];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const next of successors.get(id) ?? []) pending.push(next);
  }
  if (reachable.size !== ir.blocks.length) return false;

  // must-initialized 前向数据流：状态是「在所有到达路径上都已初始化」的绑定集合。
  // 入口处词法绑定都处于未初始化（mark-tdz），其余块初值取全集（top），
  // 沿前驱交集收敛。
  const top = new Set(protectedIds);
  const stateIn = new Map<number, Set<BindingId>>();
  for (const block of ir.blocks) stateIn.set(block.id, new Set(top));
  stateIn.set(ir.entry, new Set());

  const transfer = (
    block: BasicBlock,
    input: ReadonlySet<BindingId>,
  ): Set<BindingId> => {
    const state = new Set(input);
    for (const instruction of block.instructions) {
      if (instruction.op === "mark-tdz") {
        state.delete(instruction.binding);
        continue;
      }
      const target = initTarget(instruction);
      if (target !== undefined) state.add(target);
    }
    return state;
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const block of ir.blocks) {
      const out = transfer(block, stateIn.get(block.id)!);
      for (const nextId of successors.get(block.id) ?? []) {
        if (nextId === ir.entry) continue;
        const current = stateIn.get(nextId)!;
        let shrunk = false;
        for (const id of [...current]) {
          if (!out.has(id)) {
            current.delete(id);
            shrunk = true;
          }
        }
        if (shrunk) changed = true;
      }
    }
  }

  // 按最终状态逐条验证：任何受保护绑定在访问前必须已初始化；const 绑定不允许
  // 初始化之外的写入（否则运行时会抛 TypeError）。
  for (const block of ir.blocks) {
    const state = new Set(stateIn.get(block.id)!);
    for (const instruction of block.instructions) {
      if (instruction.op === "mark-tdz") {
        state.delete(instruction.binding);
        continue;
      }
      if (instruction.op === "mark-const") continue;
      if (instruction.op === "init-local-binding") {
        // 源槽读取先于目标槽初始化；源若是受保护绑定必须先已初始化。
        if (
          protectedIds.has(instruction.source) &&
          !state.has(instruction.source)
        ) {
          return false;
        }
        state.add(instruction.target);
        continue;
      }
      const target = initTarget(instruction);
      if (target !== undefined) {
        state.add(target);
        continue;
      }
      const access = slotAccess(instruction);
      if (access === undefined) continue;
      for (const use of access.uses) {
        if (protectedIds.has(use) && !state.has(use)) return false;
      }
      for (const def of access.defs) {
        if (!protectedIds.has(def)) continue;
        if (!state.has(def)) return false;
        if (constIds.has(def)) return false;
      }
    }
  }
  return true;
}
