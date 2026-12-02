import { describe, expect, it } from "vitest";

import { compile, executeFunction } from "@byteveil/core";

function native(source: string, name: string): (...args: unknown[]) => unknown {
  return new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
}

function runVM(source: string, name: string, args: unknown[] = []): unknown {
  const { module } = compile(source, { functionName: name });
  return executeFunction(module, 0, { args });
}

describe("A 类：简洁体箭头函数", () => {
  it("单参数表达式体", () => {
    const src = `function f() { var g = x => x + 1; return g(2); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("多参数与对象字面量结果", () => {
    const src = `function f(a, b) { var g = (x, y) => ({ x: x, y: y }); return g(a, b).x + g(a, b).y; }`;
    expect(runVM(src, "f", [2, 3])).toBe(native(src, "f")(2, 3));
  });

  it("条件表达式体", () => {
    const src = `function f(n) { var g = x => x > 0 ? x : -x; return g(n); }`;
    expect(runVM(src, "f", [-5])).toBe(native(src, "f")(-5));
  });

  it("嵌套箭头（柯里化）", () => {
    const src = `function f(a) { var g = x => y => x + y; return g(a)(3); }`;
    expect(runVM(src, "f", [4])).toBe(native(src, "f")(4));
  });

  it("闭包捕获局部变量", () => {
    const src = `function f(a) { var n = 10; var g = x => x + n; return g(a); }`;
    expect(runVM(src, "f", [5])).toBe(native(src, "f")(5));
  });
});
