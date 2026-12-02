/**
 * IR 优化 / 融合（M5：指令融合）。
 *
 * 把 `push-const k` 紧跟算术二元运算（+ - * / %）融合为 `binary-const`，
 * 在 IR 层完成（此时尚未分配代码偏移，避免重排跳转目标）。融合保持语义：
 * 栈上 [left] → [left op k]。
 */

import type { Constant } from "../bytecode/container.js";
import type {
  BasicBlock,
  BinaryOperator,
  FunctionIR,
  IRInstruction,
} from "./nodes.js";

const FUSABLE = new Set<BinaryOperator>(["+", "-", "*", "/", "%"]);

/** 对单个函数 IR 做常量二元融合。 */
export function fuseConstantBinary(ir: FunctionIR): FunctionIR {
  const blocks: BasicBlock[] = ir.blocks.map((block) => {
    const input = block.instructions;
    const output: IRInstruction[] = [];
    for (let i = 0; i < input.length; i++) {
      const current = input[i]!;
      const next = input[i + 1];
      if (
        current.op === "push-const" &&
        next &&
        next.op === "binary" &&
        FUSABLE.has(next.operator)
      ) {
        output.push({
          op: "binary-const",
          operator: next.operator,
          value: current.value as Constant,
        });
        i++; // 跳过被融合的 binary
      } else {
        output.push(current);
      }
    }
    return { ...block, instructions: output };
  });
  return { ...ir, blocks };
}
