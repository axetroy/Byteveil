import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("BigInt 字面量与运算", () => {
  it("BigInt 字面量", () => {
    const src = `function f() { return 10n; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("加法 / 减法", () => {
    const src = `function f() { return 1n + 2n - 1n; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("乘法 / 除法 / 取模 / 幂", () => {
    const src = `function f() { return [10n * 4n, 7n / 2n, 7n % 3n, 2n ** 10n]; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("比较运算", () => {
    const src = `function f() { return [5n > 3n, 2n < 1n, 3n === 3n, 3n !== 4n, 1n == 1]; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("参数与变量（非字面量）", () => {
    const src = `function f(a, b) { var x = a + b; return x * 2n; }`;
    // 传入 BigInt 参数
    expect(runVM(src, "f", [3n, 4n])).toBe(native(src, "f", [3n, 4n]));
  });

  it("循环累加", () => {
    const src = `function f(n) { var s = 0n; for (var i = 0; i < n; i++) s += BigInt(i + 1); return s; }`;
    expect(runVM(src, "f", [5])).toBe(native(src, "f", [5]));
  });

  it("String 转换", () => {
    const src = `function f() { var x = 42n; return String(x); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("数值与 BigInt 混合相加抛错（与原生一致）", () => {
    const src = `function f() { try { return (1 + 1n) === undefined; } catch (e) { return "threw"; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
