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

function compare(src: string, name = "f", args: unknown[] = []): void {
  expect(runVM(src, name, args)).toEqual(native(src, name)(...args));
}

describe("生成器 function* / yield", () => {
  it("逐个 next()", () => {
    const src = [
      "function f() {",
      "  function* g() { yield 1; yield 2; }",
      "  var it = g();",
      "  return [it.next().value, it.next().value, it.next().done];",
      "}",
    ].join("\n");
    compare(src);
  });

  it("for...of 遍历生成器", () => {
    const src = [
      "function f(n) {",
      "  function* g(k) { for (var i = 0; i < k; i++) yield i; }",
      "  var s = 0;",
      "  for (var x of g(n)) s += x;",
      "  return s;",
      "}",
    ].join("\n");
    compare(src, "f", [4]);
  });

  it("next(v) 回传值作为 yield 结果", () => {
    const src = [
      "function f() {",
      "  function* g() { var x = yield 1; return x; }",
      "  var it = g();",
      "  it.next();",
      "  return it.next(5).value;",
      "}",
    ].join("\n");
    compare(src);
  });

  it("生成器对象可迭代（展开）", () => {
    const src = [
      "function f() {",
      "  function* g() { yield 1; yield 2; yield 3; }",
      "  return [...g()].join(',');",
      "}",
    ].join("\n");
    compare(src);
  });

  it("生成器内 return 提前结束", () => {
    const src = [
      "function f() {",
      "  function* g() { yield 1; return 9; yield 2; }",
      "  var it = g();",
      "  var a = it.next();",
      "  var b = it.next();",
      "  return [a.value, b.value, b.done];",
      "}",
    ].join("\n");
    compare(src);
  });

  it("闭包与生成器", () => {
    const src = [
      "function f(n) {",
      "  function* g() { var i = 0; while (i < n) { yield i; i++; } }",
      "  var s = 0;",
      "  for (var x of g()) s += x;",
      "  return s;",
      "}",
    ].join("\n");
    compare(src, "f", [5]);
  });
});
