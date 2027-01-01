/**
 * 基本块后继的唯一真源。
 *
 * 绝大多数控制流由终结符表达，但 `cmp-branch` 是**带出边的指令**（比较为假
 * 时跳到它的 `target`），而 `inc-cmp-*` 也带出边（比较为真时跳回循环体），
 * 所以「这个块能到哪」不能再只看终结符。活跃性分析、
 * 不可达块消除、验证器都要问同一个问题，答案必须只有一处，否则某一条 pass
 * 漏掉指令级出边，就会把仍被跳转到的块当成不可达删掉、或把仍被读取的临时槽
 * 判成死值。
 */

import type { BasicBlock, BlockId } from "./nodes.js";

/** 指令级出边：块内最后一条指令若自带条件跳转，它的目标也是一条正常后继。 */
export function instructionTargets(block: BasicBlock): BlockId[] {
  const last = block.instructions[block.instructions.length - 1];
  if (last !== undefined) {
    if (last.op === "cmp-branch") return [last.target];
    if (last.op === "cmp-local-prop-const") return [last.target];
    if (last.op === "cmp-local-prop-chain-const") return [last.target];
    if (last.op === "cmp-local-const") return [last.target];
    if (last.op === "inc-cmp-local-prop-const") return [last.target];
    if (last.op === "inc-cmp-local-prop-chain-const") return [last.target];
    if (last.op === "inc-cmp-local") return [last.target];
    if (last.op === "accum-index-loop-step") return [last.loop];
    if (last.op === "accum-local-loop-step") return [last.loop];
    if (last.op === "accum-local-const-loop-step") return [last.loop];
    if (last.op === "accum-const-loop-step") return [last.loop];
    if (last.op === "accum-local-arith-loop-step") return [last.loop];
    if (last.op === "accum-local-mul-const-loop-step") return [last.loop];
    if (last.op === "array-index-accum-loop-step") return [last.loop];
    if (last.op === "iterator-next-branch") return [last.target];
    if (last.op === "iterator-next-fast-branch") return [last.target];
    if (last.op === "iterator-next-slow-branch") return [last.target];
    if (last.op === "array-index-step-branch") return [last.target];
    if (last.op === "for-in-step") return [last.target];
    if (last.op === "switch-int-table") {
      return [...last.targets, last.defaultTarget];
    }
  }
  return [];
}

/** 正常控制流后继（不含异常 / finally 处理器入口）。 */
export function controlSuccessors(block: BasicBlock): BlockId[] {
  const out = instructionTargets(block);
  const term = block.terminator;
  if (term.op === "jump") out.push(term.target);
  else if (term.op === "branch") out.push(term.then, term.else);
  return out;
}

/** 全部后继：正常控制流 + 异常处理器 + finally 清理处理器。 */
export function blockSuccessors(block: BasicBlock): BlockId[] {
  const out = controlSuccessors(block);
  if (block.handler !== undefined) out.push(block.handler);
  if (block.finallyHandler !== undefined) out.push(block.finallyHandler);
  return out;
}
