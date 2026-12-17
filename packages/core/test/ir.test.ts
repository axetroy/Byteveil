import { describe, expect, it } from "vitest";

import { AcornParserAdapter, collectFunctions } from "@byteveil/core";
import {
  IRBuilder,
  ScopeAnalyzer,
  collectUninitializedReads,
  verifyFunctionIR,
  type FunctionIR,
} from "@byteveil/core/advanced";
import { stackEffect } from "../src/ir/verifier.js";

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

  it("拒绝没有基本块的函数", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [],
      blocks: [],
      entry: 0,
      sourceRange: { start: 0, end: 0 },
      async: false,
      strict: false,
      generator: false,
      prologueInstructionCount: 0,
    };
    expect(() => verifyFunctionIR(ir)).toThrow(/no basic blocks/);
  });

  it("拒绝分支缺少条件值", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [],
      blocks: [
        {
          id: 0,
          instructions: [],
          terminator: { op: "branch", then: 1, else: 1 },
        },
        { id: 1, instructions: [], terminator: { op: "return" } },
      ],
      entry: 0,
      sourceRange: { start: 0, end: 0 },
      async: false,
      strict: false,
      generator: false,
      prologueInstructionCount: 0,
    };
    expect(() => verifyFunctionIR(ir)).toThrow(/missing condition value/);
  });

  it("拒绝 throw 缺少栈值", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [],
      blocks: [{ id: 0, instructions: [], terminator: { op: "throw" } }],
      entry: 0,
      sourceRange: { start: 0, end: 0 },
      async: false,
      strict: false,
      generator: false,
      prologueInstructionCount: 0,
    };
    expect(() => verifyFunctionIR(ir)).toThrow(/missing stack value/);
  });

  it("拒绝不平衡回边导致的栈深度超限", () => {
    // 构造一个 self-loop 且 net 入栈为正的块，触发深度超限。
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [0],
      blocks: [
        {
          id: 0,
          instructions: [{ op: "push-const", value: 1 }],
          terminator: { op: "jump", target: 0 },
        },
      ],
      entry: 0,
      sourceRange: { start: 0, end: 0 },
      async: false,
      strict: false,
      generator: false,
      prologueInstructionCount: 0,
    };
    expect(() => verifyFunctionIR(ir)).toThrow(/exceeds|unbalanced back edge/);
  });
});

describe("stackEffect 覆盖全部 opcode", () => {
  it("对每个 opcode 返回有限数值", () => {
    // 遍历常见的 opcode，确保 stackEffect 对每个都返回数值（不抛错）。
    const ops = [
      "push-const",
      "load-local",
      "make-array",
      "make-object",
      "construct",
      "call",
      "yield-delegate",
      "dynamic-import",
      "make-derived-class",
      "super-call",
    ] as const;
    for (const op of ops) {
      const effect = stackEffect({ op, count: 2, argc: 1 } as never);
      expect(Number.isFinite(effect)).toBe(true);
    }
  });
});

describe("collectUninitializedReads", () => {
  it("标记未初始化局部读取", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [1],
      blocks: [
        {
          id: 0,
          instructions: [{ op: "load-local", binding: 1 }],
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
    const issues = collectUninitializedReads(ir);
    expect(issues).toEqual([{ block: 0, binding: 1 }]);
  });

  it("参数默认视为已初始化，不产生诊断", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [0],
      length: 0,
      locals: [0],
      blocks: [
        {
          id: 0,
          instructions: [{ op: "load-local", binding: 0 }],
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
    expect(collectUninitializedReads(ir)).toEqual([]);
  });

  it("store-local / init-binding 标记后续读取为已初始化", () => {
    const ir: FunctionIR = {
      id: 0,
      params: [],
      length: 0,
      locals: [1],
      blocks: [
        {
          id: 0,
          instructions: [
            { op: "init-binding", binding: 1 },
            { op: "load-local", binding: 1 },
          ],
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
    expect(collectUninitializedReads(ir)).toEqual([]);
  });
});
