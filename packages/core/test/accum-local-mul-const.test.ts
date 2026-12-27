/**
 * `ADD_ACCUMULATE_MUL_CONST_LOCAL`：`s += i * k` 的常量乘法累加融合。
 *
 * 由 `load-local2 target first; binary-const * k; binary +; store-local target`
 * 融合而来，运行时顺序照搬展开：读两槽（TDZ）→ 乘法 → 加法 → 目标槽检查 → 写回。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

function fusedOps(source: string): string[] {
  const { module } = compile(source, { functionName: "f" });
  return disassemble(module)
    .split("\n")
    .map((line) => line.trim().split(" ")[1])
    .filter(
      (op): op is string =>
        op !== undefined && op === "ADD_ACCUMULATE_MUL_CONST_LOCAL",
    );
}

describe("常量乘法累加融合", () => {
  it("s += i * 2 融合成 accum-local-mul-const", () => {
    expect(
      fusedOps(
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i * 2; return s; }`,
      ),
    ).toEqual(["ADD_ACCUMULATE_MUL_CONST_LOCAL"]);
  });

  it("保持字符串拼接、BigInt 与对象 valueOf 的运算顺序", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) { let s = ""; for (let i = 0; i < n; i++) s += i * 2; return s; }`,
        [4],
      ],
      [
        `function f(n) { let s = 1n; for (let i = 0n; i < BigInt(n); i++) s += i * 2n; return s; }`,
        [4],
      ],
      [`function f(obj) { let s = 0; s += obj.x * 2; return s; }`, [{ x: 5 }]],
    ];
    for (const [src, args] of cases) {
      const native = new Function(`${src}\nreturn f;`)() as (
        ...a: unknown[]
      ) => unknown;
      const { module } = compile(src, { functionName: "f" });
      expect(executeFunction(module, 0, { args })).toBe(native(...args));
    }
  });

  it("const 目标槽重新赋值仍抛 TypeError", () => {
    const source = `function f(n) { const s = 0; for (let i = 0; i < n; i++) s += i * 2; return s; }`;
    const { module } = compile(source, { functionName: "f" });
    expect(() => executeFunction(module, 0, { args: [2] })).toThrow(TypeError);
  });

  it("自递归 sub-const 调用保持遮蔽慢路径", () => {
    const source = `function f(n) { if (n <= 1) return n; return f(n - 1) + f(n - 2); }`;
    const { module } = compile(source, { functionName: "f" });
    expect(disassemble(module)).toContain("CALL_SELF_LOCAL_SUB_CONST");
    expect(executeFunction(module, 0, { args: [10] })).toBe(55);
  });
});
