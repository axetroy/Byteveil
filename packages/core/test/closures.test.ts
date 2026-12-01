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

describe("M4 闭包：共享可变状态", () => {
  it("计数器闭包连续调用", () => {
    const src = `
      function f() {
        var n = 0;
        function inc() { n += 1; return n; }
        return [inc(), inc(), inc()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f")());
  });

  it("多个闭包共享同一变量", () => {
    const src = `
      function f() {
        var n = 0;
        function inc() { n += 1; return n; }
        function get() { return n; }
        inc(); inc();
        return get();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("捕获参数", () => {
    const src = `
      function f(x) {
        function g() { return x; }
        return g();
      }`;
    expect(runVM(src, "f", [5])).toBe(native(src, "f")(5));
  });

  it("多层嵌套闭包", () => {
    const src = `
      function f() {
        var a = 1;
        function g() {
          var b = 2;
          function h() { return a + b; }
          return h();
        }
        return g();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("函数表达式闭包", () => {
    const src = `
      function f() {
        var n = 0;
        var inc = function () { n += 1; return n; };
        return inc();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("闭包作为返回值被再次调用", () => {
    const src = `
      function f() {
        var n = 10;
        function make() { return function () { n += 5; return n; }; }
        var g = make();
        return [g(), g()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f")());
  });
});
