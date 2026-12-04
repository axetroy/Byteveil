import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

// new Function 作为宿主构造器原样调用（函数体在宿主全局作用域编译）。
// 其动态生成的代码本身无法被虚拟化，这里只验证宿主 passthrough 语义。
describe("new Function（宿主原样调用）", () => {
  it("基本求值", () => {
    const src = `function f() { var g = new Function("return 1 + 2"); return g(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("带形参", () => {
    const src = `function f() { var g = new Function("a", "b", "return a + b"); return g(2, 3); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("通过别名构造", () => {
    const src = `function f() { var F = Function; var g = new F("return 7"); return g(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("不 new 直接调用 Function", () => {
    const src = `function f() { return Function("return 4")(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("语法错误抛出 SyntaxError", () => {
    const src = `function f() { try { new Function("var ="); return "no"; } catch (e) { return e instanceof SyntaxError; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("可访问宿主全局", () => {
    const src = `function f() { var g = new Function("return typeof Object"); return g(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("按宿主全局作用域编译，不读取 VM 局部变量", () => {
    // 宿主 passthrough：函数体在全局作用域编译，VM 局部 x 不可见，typeof 为 "undefined"。
    const src = `function f() { var x = 5; var g = new Function("return typeof x"); return g(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
