import { describe, expect, it } from "vitest";

import { AcornParserAdapter, collectFunctions } from "@byteveil/core";
import {
  IRBuilder,
  ScopeAnalyzer,
  verifyFunctionIR,
  type FunctionIR,
} from "@byteveil/core/advanced";

function buildIR(source: string) {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "module",
    ecmaVersion: "latest",
  });
  const fn = collectFunctions(ast)[0];
  if (!fn) throw new Error("no function");
  const analyzed = new ScopeAnalyzer().analyze(fn);
  const builder = new IRBuilder(analyzed, fn);
  builder.compileBody();
  return builder.build();
}

describe("IR 构建与验证", () => {
  it("为 if / for 生成合法 CFG", () => {
    const ir = buildIR(`
      function f(n) {
        let s = 0;
        for (let i = 0; i < n; i++) { s += i; }
        if (s > 10) { return s; }
        return 0;
      }
    `);
    expect(ir.blocks.length).toBeGreaterThan(1);
    expect(() => verifyFunctionIR(ir)).not.toThrow();
  });

  it("拒绝操作数栈下溢", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [1],
      blocks: [
        {
          id: 0,
          instructions: [{ op: "store-local", binding: 1 }],
          terminator: { op: "return" },
        },
      ],
      entry: 0,
      sourceRange: { start: 0, end: 0 },
      async: false,
      strict: false,
      generator: false,
      prologueInstructionCount: 0,
    };
    expect(() => verifyFunctionIR(ir)).toThrow(/underflow/);
  });

  it("拒绝未知绑定", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [],
      blocks: [
        {
          id: 0,
          instructions: [{ op: "load-local", binding: 99 }],
          terminator: { op: "return" },
        },
      ],
      entry: 0,
      sourceRange: { start: 0, end: 0 },
      async: false,
      strict: false,
      generator: false,
      prologueInstructionCount: 0,
    };
    expect(() => verifyFunctionIR(ir)).toThrow(/unknown binding/);
  });

  it("拒绝不存在的跳转目标", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [],
      blocks: [
        { id: 0, instructions: [], terminator: { op: "jump", target: 5 } },
      ],
      entry: 0,
      sourceRange: { start: 0, end: 0 },
      async: false,
      strict: false,
      generator: false,
      prologueInstructionCount: 0,
    };
    expect(() => verifyFunctionIR(ir)).toThrow(/target block 5 does not exist/);
  });
});
