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

describe("宿主可调用 VM 函数", () => {
  it("typeof VM 函数为 function", () => {
    const src = `function f() { return typeof (function() {}); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("传给宿主 forEach 回调", () => {
    const src = `function f(a) { var r = 0; a.forEach(function(x) { r += x; }); return r; }`;
    expect(runVM(src, "f", [[1, 2, 3]])).toBe(native(src, "f")([1, 2, 3]));
  });

  it("传给宿主 map 回调并 thisArg", () => {
    const src = `function f(a) { return a.map(function(x) { return x + this.k; }, { k: 10 }).join(","); }`;
    expect(runVM(src, "f", [[1, 2]])).toBe(native(src, "f")([1, 2]));
  });

  it("作为宿主函数参数被调用", () => {
    const src = `function f() { function applyTwice(fn) { return fn() + fn(); } return applyTwice(function() { return 21; }); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("严格模式函数 this 为 undefined", () => {
    const src = `function f() { function g() { "use strict"; return this === undefined; } return g(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("严格模式函数禁止访问 arguments", () => {
    const src = `function f() { function g() { "use strict"; } try { return g.arguments; } catch (e) { return e instanceof TypeError; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });
});
