import { describe, expect, it } from "vitest";

import { NO_NAME } from "@byteveil/core";
import {
  TEMP_BINDING_BASE,
  type FunctionIR,
  type IRInstruction,
} from "../src/ir/nodes.js";
import { pruneUnreachableFunctions } from "../src/ir/prune.js";
import { MAX_TEMP_SLOTS } from "../src/ir/slots.js";

function fakeIr(
  id: number,
  instructions: IRInstruction[],
  overrides: Partial<FunctionIR> = {},
): FunctionIR {
  return {
    id,
    params: [],
    length: 0,
    locals: [],
    blocks: [
      {
        id: 0,
        instructions,
        terminator: { op: "return" },
      },
    ],
    entry: 0,
    sourceRange: { start: 0, end: 0 },
    async: false,
    strict: false,
    generator: false,
    hasNestedFunction: false,
    prologueInstructionCount: 0,
    ...overrides,
  };
}

describe("函数表可达性裁剪", () => {
  it("无裁剪时按指令重算 hasNestedFunction", () => {
    const staleTrue = fakeIr(0, [{ op: "push-const", value: 1 }], {
      hasNestedFunction: true,
    });
    const fixedFalse = pruneUnreachableFunctions([staleTrue], 0);
    expect(fixedFalse[0]!.hasNestedFunction).toBe(false);

    const child = fakeIr(1, [{ op: "push-const", value: 2 }]);
    const staleFalse = fakeIr(0, [{ op: "make-closure", function: 1 }], {
      hasNestedFunction: false,
    });
    const fixedTrue = pruneUnreachableFunctions([staleFalse, child], 0);
    expect(fixedTrue).toHaveLength(2);
    expect(fixedTrue[0]!.hasNestedFunction).toBe(true);
  });

  it("裁剪后重排函数 id 与临时绑定", () => {
    const temp = TEMP_BINDING_BASE + 2 * MAX_TEMP_SLOTS + 3;
    const root = fakeIr(0, [{ op: "make-closure", function: 2 }]);
    const dead = fakeIr(1, [{ op: "push-const", value: "dead" }]);
    const keptChild = fakeIr(
      2,
      [
        { op: "store-local", binding: temp },
        { op: "load-local", binding: temp },
      ],
      { locals: [temp] },
    );
    const result = pruneUnreachableFunctions([root, dead, keptChild], 0);
    expect(result.map((ir) => ir.id)).toEqual([0, 1]);
    expect(result[1]!.locals).toEqual([
      TEMP_BINDING_BASE + 1 * MAX_TEMP_SLOTS + 3,
    ]);
    expect(result[1]!.blocks[0]!.instructions[0]).toMatchObject({
      op: "store-local",
      binding: TEMP_BINDING_BASE + 1 * MAX_TEMP_SLOTS + 3,
    });
  });

  it("同一函数被多处引用时只遍历一次", () => {
    const root = fakeIr(0, [
      { op: "make-closure", function: 1 },
      { op: "make-closure", function: 1 },
    ]);
    const child = fakeIr(1, [{ op: "push-const", value: 1 }]);
    const result = pruneUnreachableFunctions([root, child], 0);
    expect(result).toHaveLength(2);
    expect(result[0]!.hasNestedFunction).toBe(true);
  });

  it("类构造器哨兵 NO_NAME 不视为函数引用", () => {
    const root = fakeIr(0, [
      { op: "make-class", ctor: NO_NAME },
      { op: "make-derived-class", ctor: NO_NAME },
    ]);
    const result = pruneUnreachableFunctions([root], 0);
    expect(result).toHaveLength(1);
    expect(result[0]!.hasNestedFunction).toBe(false);
    expect(result[0]!.blocks[0]!.instructions[0]).toEqual({
      op: "make-class",
      ctor: NO_NAME,
    });
  });

  it("引用不存在的函数 id 时拒绝重映射", () => {
    const root = fakeIr(0, [{ op: "make-closure", function: 99 }]);
    const dead = fakeIr(1, [{ op: "push-const", value: 0 }]);
    expect(() => pruneUnreachableFunctions([root, dead], 0)).toThrow(
      /unreachable function 99/,
    );
  });

  it("临时绑定不属于当前函数时报错", () => {
    const lower = fakeIr(
      2,
      [{ op: "load-local", binding: TEMP_BINDING_BASE + 1 }],
      { locals: [TEMP_BINDING_BASE + 1] },
    );
    const rootLower = fakeIr(0, [{ op: "make-closure", function: 2 }]);
    const dead1 = fakeIr(1, [{ op: "push-const", value: 0 }]);
    expect(() =>
      pruneUnreachableFunctions([rootLower, dead1, lower], 0),
    ).toThrow(/does not belong to function 2/);

    const tooHigh = TEMP_BINDING_BASE + 2 * MAX_TEMP_SLOTS + MAX_TEMP_SLOTS;
    const upper = fakeIr(2, [{ op: "load-local", binding: tooHigh }], {
      locals: [tooHigh],
    });
    expect(() =>
      pruneUnreachableFunctions([rootLower, dead1, upper], 0),
    ).toThrow(/does not belong to function 2/);
  });
});
