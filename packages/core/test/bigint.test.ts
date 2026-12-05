import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("BigInt 字面量与运算", () => {
  it("BigInt 字面量", () => {
    const src = `function f() { return 10n; }`;
    expectVM(src, "f", 10n);
  });

  it("加法 / 减法", () => {
    const src = `function f() { return 1n + 2n - 1n; }`;
    expectVM(src, "f", 2n);
  });

  it("乘法 / 除法 / 取模 / 幂", () => {
    const src = `function f() { return [10n * 4n, 7n / 2n, 7n % 3n, 2n ** 10n]; }`;
    expectVM(src, "f", [40n, 3n, 1n, 1024n]);
  });

  it("比较运算", () => {
    const src = `function f() { return [5n > 3n, 2n < 1n, 3n === 3n, 3n !== 4n, 1n == 1]; }`;
    expectVM(src, "f", [true, false, true, true, true]);
  });

  it("参数与变量（非字面量）", () => {
    const src = `function f(a, b) { var x = a + b; return x * 2n; }`;
    expectVM(src, "f", 14n, [3n, 4n]);
  });

  it("循环累加", () => {
    const src = `function f(n) { var s = 0n; for (var i = 0; i < n; i++) s += BigInt(i + 1); return s; }`;
    expectVM(src, "f", 15n, [5]);
  });

  it("String 转换", () => {
    const src = `function f() { var x = 42n; return String(x); }`;
    expectVM(src, "f", "42");
  });

  it("数值与 BigInt 混合相加抛错（与原生一致）", () => {
    const src = `function f() { try { return (1 + 1n) === undefined; } catch (e) { return "threw"; } }`;
    expectVM(src, "f", "threw");
  });
});
