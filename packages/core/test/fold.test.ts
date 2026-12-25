import { describe, expect, it } from "vitest";

import type { BinaryOperator, UnaryOperator } from "../src/ir/nodes.js";
import {
  NO_FOLD,
  foldConstantBinary,
  foldConstantUnary,
  isTruthyConstant,
} from "../src/ir/fold.js";

describe("常量折叠", () => {
  it("null 是原始值，可安全参与比较折叠", () => {
    expect(foldConstantBinary("==", 1, null)).toBe(false);
    expect(foldConstantBinary("!=", 1, null)).toBe(true);
    expect(foldConstantBinary("===", null, null)).toBe(true);
    expect(foldConstantBinary("!==", null, undefined)).toBe(true);
    expect(foldConstantBinary(">=", null, 0)).toBe(true);
  });

  it("对象常量（RegExp）不参与任何运算折叠", () => {
    expect(foldConstantBinary("==", /a/, /a/)).toBeUndefined();
    expect(foldConstantBinary("===", /a/, /a/)).toBeUndefined();
    expect(foldConstantBinary("+", /a/, "x")).toBeUndefined();
  });

  it("各类可折叠运算符与原生语义一致", () => {
    const cases: readonly [BinaryOperator, unknown, unknown, unknown][] = [
      ["+", 1, 2, 3],
      ["+", "a", "b", "ab"],
      ["-", 5, 2, 3],
      ["*", 3, 4, 12],
      ["/", 7, 2, 3.5],
      ["%", 7, 3, 1],
      ["**", 2, 10, 1024],
      ["&", 5, 3, 1],
      ["|", 5, 2, 7],
      ["^", 5, 3, 6],
      ["<<", 1, 4, 16],
      [">>", -8, 1, -4],
      [">>>", -1, 1, 2147483647],
      ["<", 1, 2, true],
      [">", 1, 2, false],
      ["<=", 2, 2, true],
      [">=", 1, 2, false],
      ["==", 1, "1", true],
      ["!=", 1, "1", false],
      ["===", 1, 1, true],
      ["!==", 1, "1", true],
      ["+", 1n, 2n, 3n],
      ["<", 1n, 2, true],
    ];
    for (const [operator, a, b, expected] of cases) {
      expect(foldConstantBinary(operator, a as never, b as never)).toBe(
        expected,
      );
    }
  });

  it("无法折叠的运算返回 undefined", () => {
    expect(
      foldConstantBinary("instanceof" as BinaryOperator, 1, 2),
    ).toBeUndefined();
    expect(foldConstantBinary("in" as BinaryOperator, 1, 2)).toBeUndefined();
    // BigInt 与 Number 混用运行时抛错，保留运行时语义。
    expect(foldConstantBinary("+", 1n, 1)).toBeUndefined();
  });

  it("一元常量折叠覆盖各运算符与边界值", () => {
    const cases: readonly [UnaryOperator, unknown, unknown][] = [
      ["!", undefined, true],
      ["!", null, true],
      ["!", false, true],
      ["!", 0, true],
      ["!", -0, true],
      ["!", Number.NaN, true],
      ["!", 0n, true],
      ["!", "", true],
      ["!", "0", false],
      ["!", 1n, false],
      ["!", /a/, false],
      ["typeof", undefined, "undefined"],
      ["typeof", null, "object"],
      ["typeof", true, "boolean"],
      ["typeof", 1, "number"],
      ["typeof", Number.NaN, "number"],
      ["typeof", 1n, "bigint"],
      ["typeof", "x", "string"],
      ["typeof", /a/, "object"],
      ["void", undefined, undefined],
      ["void", 0, undefined],
      ["void", /a/, undefined],
      ["+", 1, 1],
      ["+", "-3.5", -3.5],
      ["+", "", 0],
      ["+", "0x10", 16],
      ["+", null, 0],
      ["+", true, 1],
      ["+", false, 0],
      ["+", undefined, Number.NaN],
      ["-", 3, -3],
      ["-", -0, 0],
      ["-", "4", -4],
      ["-", null, -0],
      ["-", 5n, -5n],
      ["~", 0, -1],
      ["~", 1, -2],
      ["~", -1, 0],
      ["~", 1n, -2n],
    ];
    for (const [operator, value, expected] of cases) {
      const result = foldConstantUnary(operator, value as never);
      expect(result).not.toBe(NO_FOLD);
      expect(Object.is(result, expected)).toBe(true);
    }
    // 保留运行时抛错 / 对象转换副作用的情形不折叠。
    expect(foldConstantUnary("+", 1n)).toBe(NO_FOLD);
    expect(foldConstantUnary("+", /a/)).toBe(NO_FOLD);
    expect(foldConstantUnary("-", /a/)).toBe(NO_FOLD);
    expect(foldConstantUnary("~", /a/)).toBe(NO_FOLD);
  });

  it("常量真值判定覆盖各原始值", () => {
    expect(isTruthyConstant(undefined)).toBe(false);
    expect(isTruthyConstant(null)).toBe(false);
    expect(isTruthyConstant(false)).toBe(false);
    expect(isTruthyConstant(true)).toBe(true);
    expect(isTruthyConstant(0)).toBe(false);
    expect(isTruthyConstant(-1)).toBe(true);
    expect(isTruthyConstant(Number.NaN)).toBe(false);
    expect(isTruthyConstant(0n)).toBe(false);
    expect(isTruthyConstant(1n)).toBe(true);
    expect(isTruthyConstant("")).toBe(false);
    expect(isTruthyConstant("x")).toBe(true);
    expect(isTruthyConstant(/a/)).toBe(true);
  });
});
