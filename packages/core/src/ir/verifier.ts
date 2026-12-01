/**
 * IR 验证器。
 *
 * 在 IR → 字节码之前运行，检查：绑定 / 块 / 跳转目标合法，以及每个基本块的
 * 操作数栈深度自洽（无下溢、终结时栈平衡）。它能在编译期发现大量降级错误。
 */

import type { BindingId } from "../analysis/binding.js";
import type { FunctionIR, IRInstruction, Terminator } from "./nodes.js";

/** 计算单条指令对操作数栈的净影响（入栈为正，出栈为负）。 */
function stackEffect(instruction: IRInstruction): number {
  switch (instruction.op) {
    case "push-const":
    case "push-undefined":
    case "load-local":
    case "load-global":
    case "load-this":
    case "new-object":
    case "new-array":
    case "load-up":
    case "make-closure":
    case "dup":
      return 1;
    case "store-local":
    case "store-up":
    case "pop":
    case "get-property":
    case "binary":
      return -1;
    case "set-property":
      return -3;
    case "unary":
      return 0;
    case "call":
      return -instruction.argc - 1;
  }
}

export function verifyFunctionIR(ir: FunctionIR): void {
  if (ir.blocks.length === 0) {
    throw new Error("IR 验证失败：函数没有基本块");
  }

  const validBindings = new Set<BindingId>([...ir.params, ...ir.locals]);
  const blockIds = new Set(ir.blocks.map((block) => block.id));

  const assertBinding = (binding: BindingId, where: string): void => {
    if (!validBindings.has(binding)) {
      throw new Error(`IR 验证失败：${where} 引用了未知绑定 ${binding}`);
    }
  };

  for (const block of ir.blocks) {
    let depth = 0;

    for (const instruction of block.instructions) {
      switch (instruction.op) {
        case "load-local":
        case "store-local":
          assertBinding(instruction.binding, `块 ${block.id}`);
          break;
        default:
          break;
      }
      depth += stackEffect(instruction);
      if (depth < 0) {
        throw new Error(`IR 验证失败：块 ${block.id} 操作数栈下溢`);
      }
    }

    const terminator: Terminator = block.terminator;
    switch (terminator.op) {
      case "jump":
        requireDepth(terminator.op, depth, 0, block.id);
        requireBlock(terminator.target, blockIds, block.id);
        break;
      case "branch":
        requireDepth(terminator.op, depth, 1, block.id);
        requireBlock(terminator.then, blockIds, block.id);
        requireBlock(terminator.else, blockIds, block.id);
        break;
      case "return":
      case "throw":
        requireDepth(terminator.op, depth, 1, block.id);
        break;
      case "unreachable":
        requireDepth(terminator.op, depth, 0, block.id);
        break;
    }
  }

  if (!blockIds.has(ir.entry)) {
    throw new Error(`IR 验证失败：入口块 ${ir.entry} 不存在`);
  }
}

function requireDepth(
  op: string,
  actual: number,
  expected: number,
  blockId: number,
): void {
  if (actual !== expected) {
    throw new Error(
      `IR 验证失败：块 ${blockId} 的 ${op} 期望栈深 ${expected}，实际 ${actual}`,
    );
  }
}

function requireBlock(
  target: number,
  blockIds: Set<number>,
  blockId: number,
): void {
  if (!blockIds.has(target)) {
    throw new Error(`IR 验证失败：块 ${blockId} 跳转目标 ${target} 不存在`);
  }
}
