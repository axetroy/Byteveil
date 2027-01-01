import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";

import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type FunctionIR,
  type IRInstruction,
} from "../src/ir/nodes.js";
import { proveIteratorNextSlots } from "../src/ir/slots.js";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `ITERATOR_NEXT_BRANCH` 的两槽 TDZ 检查消除。
 *
 * 编译器生成的迭代器 / next 槽在循环前置块一次性赋值、循环内只读；
 * 静态证明成立后发射 `ITERATOR_NEXT_UNCHECKED_BRANCH`，运行时直接读 cell.value。
 * 这里同时锁定「能Prove时必须发射」与「证明不成立时必须保守」两侧。
 */

const T1 = TEMP_BINDING_BASE + 1;
const T2 = TEMP_BINDING_BASE + 2;

function makeIR(blocks: BasicBlock[], locals = [1, T1, T2]): FunctionIR {
  return {
    id: 0,
    params: [1],
    length: 1,
    locals,
    blocks,
    entry: 0,
    prologueInstructionCount: 0,
    sourceRange: { start: 0, end: 0 },
    async: false,
    strict: false,
    generator: false,
  };
}

function store(binding: number): IRInstruction {
  return { op: "store-local", binding };
}

function hasUnchecked(ir: FunctionIR): boolean {
  return ir.blocks.some((block) =>
    block.instructions.some(
      (instruction) =>
        instruction.op === "iterator-next-branch" &&
        instruction.unchecked === true,
    ),
  );
}

describe("ITERATOR_NEXT_BRANCH 两槽 TDZ 检查消除", () => {
  it("for-of 的编译器临时槽发射免 TDZ 的快/慢专用指令", () => {
    const source = `function f(arr) { let s = 0; for (const x of arr) s += Math.abs(x) * 2; return s; }`;
    const { ir, module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const asm = disassemble(module);
    expect(asm).toContain("ITERATOR_IS_FAST");
    expect(asm).toContain("ITERATOR_NEXT_FAST_BRANCH");
    expect(asm).toContain("ITERATOR_NEXT_SLOW_BRANCH");
    expect(asm).not.toMatch(
      /^\s*\d+: ITERATOR_NEXT(_UNCHECKED)?_BRANCH \d+ \d+ \d+$/m,
    );
    expect(
      ir.blocks.some((b) =>
        b.instructions.some((i) => i.op === "iterator-next-branch"),
      ),
    ).toBe(false);
  });

  it("数组快速路径与自定义迭代器慢路径语义与原生一致", () => {
    expectVMMatchesNative(
      `function f(arr) { let s = 0; for (const x of arr) s += x; return s; }`,
      "f",
      [[1, 2, 3, 4]],
    );
    expectVMMatchesNative(
      `function f() {
        let reads = 0;
        const it = { i: 0, get next() { reads++; return function () { return this.i < 2 ? { value: this.i++, done: false } : { value: undefined, done: true }; }; } };
        const o = { [Symbol.iterator]() { return it; } };
        let s = 0;
        for (const x of o) s += x;
        return [s, reads];
      }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() {
        let closed = 0;
        const o = { [Symbol.iterator]() { let i = 0; return { next() { return { value: i++, done: false }; }, return() { closed++; return {}; } }; } };
        for (const x of o) { if (x === 2) break; }
        return closed;
      }`,
      "f",
      [],
    );
  });

  it("嵌套 for-of 与 for-of 中的闭包捕获仍与原生一致", () => {
    expectVMMatchesNative(
      `function f(a) { let s = 0; for (const x of a) for (const y of a) s += x * y; return s; }`,
      "f",
      [[1, 2, 3]],
    );
    expectVMMatchesNative(
      `function f(a) { const fs = []; for (const x of a) fs.push(() => x); return fs.map((g) => g()).join(","); }`,
      "f",
      [[1, 2, 3]],
    );
  });

  it("单一定值且必达初始化时允许跳过检查", () => {
    const ir = makeIR([
      {
        id: 0,
        instructions: [store(T1), store(T2)],
        terminator: { op: "jump", target: 1 },
      },
      {
        id: 1,
        instructions: [
          { op: "iterator-next-branch", iterator: T1, next: T2, target: 1 },
        ],
        terminator: { op: "jump", target: 1 },
      },
    ]);
    expect(hasUnchecked(proveIteratorNextSlots(ir, new Set()))).toBe(true);
  });

  it("循环内再次写入该槽时保守保留检查", () => {
    const ir = makeIR([
      {
        id: 0,
        instructions: [store(T1), store(T2)],
        terminator: { op: "jump", target: 1 },
      },
      {
        id: 1,
        instructions: [
          { op: "iterator-next-branch", iterator: T1, next: T2, target: 1 },
          store(T2),
        ],
        terminator: { op: "jump", target: 1 },
      },
    ]);
    expect(hasUnchecked(proveIteratorNextSlots(ir, new Set()))).toBe(false);
  });

  it("定值未在所有路径上必达时保守保留检查", () => {
    const ir = makeIR([
      {
        id: 0,
        instructions: [store(T1)],
        terminator: { op: "branch", then: 1, else: 2 },
      },
      {
        id: 1,
        instructions: [store(T2)],
        terminator: { op: "jump", target: 2 },
      },
      {
        id: 2,
        instructions: [
          { op: "iterator-next-branch", iterator: T1, next: T2, target: 1 },
        ],
        terminator: { op: "jump", target: 2 },
      },
    ]);
    // T2 虽只有一个定值，但只在一条分支上执行，必达初始化不成立。
    expect(hasUnchecked(proveIteratorNextSlots(ir, new Set()))).toBe(false);
  });

  it("同一块内定值发生在 iterator-next 之后时不误判", () => {
    const ir = makeIR([
      {
        id: 0,
        instructions: [
          { op: "iterator-next-branch", iterator: T1, next: T2, target: 1 },
          store(T1),
          store(T2),
        ],
        terminator: { op: "jump", target: 0 },
      },
    ]);
    expect(hasUnchecked(proveIteratorNextSlots(ir, new Set()))).toBe(false);
  });

  it("用户绑定、被捕获绑定或受 TDZ 标记影响的槽一律保守", () => {
    const base = (): BasicBlock[] => [
      {
        id: 0,
        instructions: [store(T1), store(T2)],
        terminator: { op: "jump", target: 1 },
      },
      {
        id: 1,
        instructions: [
          { op: "iterator-next-branch", iterator: T1, next: T2, target: 1 },
        ],
        terminator: { op: "jump", target: 1 },
      },
    ];
    expect(
      hasUnchecked(proveIteratorNextSlots(makeIR(base()), new Set([T1]))),
    ).toBe(false);
    const tdzBlocks = base();
    tdzBlocks[0]!.instructions.push({ op: "mark-tdz", binding: T2 });
    expect(
      hasUnchecked(proveIteratorNextSlots(makeIR(tdzBlocks), new Set())),
    ).toBe(false);
    const userBlocks = base();
    userBlocks[0]!.instructions.push(store(5));
    const userIR = makeIR([
      userBlocks[0]!,
      {
        id: 1,
        instructions: [
          { op: "iterator-next-branch", iterator: T1, next: 5, target: 1 },
        ],
        terminator: { op: "jump", target: 1 },
      },
    ]);
    expect(hasUnchecked(proveIteratorNextSlots(userIR, new Set()))).toBe(false);
  });
});
