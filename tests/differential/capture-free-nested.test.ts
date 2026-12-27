/**
 * 差分：无捕获嵌套函数解锁平坦帧。
 *
 * 函数体内创建的嵌套函数若全部不捕获外层绑定，本帧环境不会被任何闭包持有，
 * 可清除 hasNestedFunction（128）并进入平坦帧 / 无保护路径。这里验证解锁后的
 * 语义与原生一致，且仍捕获外层时保持受保护路径。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

type Outcome = { value?: unknown; error?: string };

function outcome(run: () => unknown): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    return {
      error: (error as { constructor?: { name?: string } })?.constructor?.name,
    };
  }
}

function expectMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
): void {
  const nativeFn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  const native = outcome(() => nativeFn(...args));
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const vm = outcome(() => executeFunction(module, 0, { args }));
  expect(vm).toEqual(native);
}

describe("差分：无捕获嵌套函数与平坦帧", () => {
  it("无捕获嵌套函数允许主函数进入平坦帧", () => {
    const src = `function f(n) { const g = (x) => x * 2; let s = 0; for (let i = 0; i < n; i++) s += g(i); return s; }`;
    const { module } = compile(src, { functionName: "f" });
    expect(module.functions[0]!.flags & 1024).not.toBe(0);
    expect(disassemble(module)).toContain("MAKE_CLOSURE");
    expectMatchesNative(src, "f", [10]);
  });

  it("无捕获函数的逃逸 / 调用 / NFE / this / arguments 语义一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        "function f(n) { const g = function(x) { return x + 1; }; return g(n) + g.call(null, n); }",
        [7],
      ],
      [
        "function f(n) { return (function named(x) { return named.name === 'named' ? x * 3 : -1; })(n); }",
        [4],
      ],
      [
        "function f(n) { const g = function() { return this === undefined ? 1 : 2; }; return [g.call(undefined), g.call({})]; }",
        [1],
      ],
      [
        "function f(n) { const g = function() { return arguments.length; }; return g(1, 2, 3); }",
        [0],
      ],
      [
        "function f(n) { const C = class { constructor(x) { this.v = x; } }; return new C(n).v; }",
        [9],
      ],
      [
        "function f(n) { const arr = []; for (let i = 0; i < n; i++) arr.push((x) => x + i * 0); return arr.map((g) => g(2)).join(','); }",
        [3],
      ],
    ];
    for (const [src, args] of cases) expectMatchesNative(src, "f", args);
  });

  it("仍捕获外层的嵌套函数保持非平坦帧", () => {
    const src = `function f(n) { let total = 0; for (let i = 0; i < n; i++) { const g = () => total + i; total = g(); } return total; }`;
    const { module } = compile(src, { functionName: "f" });
    expect(module.functions[0]!.flags & 1024).toBe(0);
    expectMatchesNative(src, "f", [5]);
  });

  it("三级嵌套中孙函数捕获祖父绑定时祖父帧仍保持非平坦", () => {
    const cases = [
      `function f() { var a = 1; function g() { var b = 2; function h() { return a + b; } return h(); } return g(); }`,
      `function f() { var n = 10; function make() { return function () { n += 5; return n; }; } var g = make(); return [g(), g()]; }`,
    ];
    for (const src of cases) {
      const { module } = compile(src, { functionName: "f" });
      expect(module.functions[0]!.flags & 128).not.toBe(0);
      expect(module.functions[0]!.flags & 1024).toBe(0);
      expectMatchesNative(src, "f", []);
    }
  });
});
