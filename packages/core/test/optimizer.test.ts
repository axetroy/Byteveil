import { describe, expect, it } from "vitest";

import type { FunctionIR } from "../src/ir/nodes.js";
import { optimizeFunctionIR } from "../src/ir/optimizer.js";
import { verifyFunctionIR } from "../src/ir/verifier.js";

function makeIr(blocks: FunctionIR["blocks"]): FunctionIR {
  return {
    id: 0,
    params: [],
    length: 0,
    locals: [],
    blocks,
    entry: 0,
    sourceRange: { start: 0, end: 0 },
    async: false,
    strict: false,
    generator: false,
    hasNestedFunction: false,
    prologueInstructionCount: 0,
  };
}

describe("优化器终结符化简", () => {
  it("then 与 else 相同的 branch 改成 jump 时仍消费条件值", () => {
    // 循环里每轮到达该 branch 时栈上都有一个条件值；若直接变成 jump 而
    // 不弹出该值，回边会让栈深无限增长（验证器会以 4097 报错）。
    const ir = makeIr([
      { id: 0, instructions: [], terminator: { op: "jump", target: 1 } },
      {
        id: 1,
        instructions: [{ op: "load-local", binding: 0 }],
        terminator: { op: "branch", then: 2, else: 2 },
      },
      { id: 2, instructions: [], terminator: { op: "jump", target: 1 } },
    ]);
    ir.params.push(0);
    const optimized = optimizeFunctionIR(ir);
    const branchBlock = optimized.blocks.find((block) => block.id === 1)!;
    // 空的 jump 块会被线索化折叠到最终目标 1。
    expect(branchBlock.terminator).toEqual({ op: "jump", target: 1 });
    expect(branchBlock.instructions.at(-1)).toEqual({ op: "pop" });
    expect(() => verifyFunctionIR(optimized)).not.toThrow();
  });

  it("条件值来自 push-const 时删除该常量而非保留 pop", () => {
    const ir = makeIr([
      {
        id: 0,
        instructions: [{ op: "push-const", value: true }],
        terminator: { op: "branch", then: 1, else: 1 },
      },
      { id: 1, instructions: [], terminator: { op: "return" } },
    ]);
    const optimized = optimizeFunctionIR(ir);
    expect(optimized.blocks[0]!.instructions).toEqual([]);
    expect(optimized.blocks[0]!.terminator).toEqual({ op: "jump", target: 1 });
    expect(() => verifyFunctionIR(optimized)).not.toThrow();
  });
});
