import { describe, expect, it } from "vitest";

import { BytecodeBuilder, execute } from "@byteveil/core/advanced";

/**
 * 差分测试：同一组输入分别用原生 JS 与 VM 执行，比较返回值。
 * 覆盖算术与比较，确保 VM 运算语义与宿主 JS 一致（含 NaN / Infinity / -0）。
 */

function buildBinary(op: "add" | "sub" | "mul" | "div" | "lt" | "strictEq") {
  const b = new BytecodeBuilder();
  b.beginFunction({ paramCount: 2 });
  b.loadLocal(0).loadLocal(1);
  b[op]();
  b.return_();
  b.endFunction();
  return b.build();
}

const CASES: Array<[number, number]> = [
  [2, 3],
  [-5, 5],
  [0, 0],
  [1.5, 2.25],
  [Number.NaN, 1],
  [Number.POSITIVE_INFINITY, 2],
  [-0, 0],
];

describe("差分：算术与比较", () => {
  it("add/sub/mul/div/lt/strictEq 与原生一致", () => {
    for (const [a, b] of CASES) {
      expect(execute(buildBinary("add"), { args: [a, b] })).toBe(a + b);
      expect(execute(buildBinary("sub"), { args: [a, b] })).toBe(a - b);
      expect(execute(buildBinary("mul"), { args: [a, b] })).toBe(a * b);
      expect(execute(buildBinary("div"), { args: [a, b] })).toBe(a / b);
      expect(execute(buildBinary("lt"), { args: [a, b] })).toBe(a < b);
      expect(execute(buildBinary("strictEq"), { args: [a, b] })).toBe(a === b);
    }
  });
});
