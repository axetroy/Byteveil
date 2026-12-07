import { describe, expect, it } from "vitest";

import { expectVM, expectVMThrows, runVM } from "./helpers.js";

// 直接 eval 的字面量代码在编译期内联，与当前函数共享词法环境；
// 非字面量 / 间接 eval 仍交给宿主 passthrough。
describe("eval（直接内联与宿主调用）", () => {
  it("严格 eval 允许 let 词法声明", () => {
    const src = `function f() { "use strict"; return eval("class C {} let a = 42; a;"); }`;
    expectVM(src, "f", 42);
  });

  it("严格 eval 仍拒绝把 let 当作标识符", () => {
    const src = `function f() { "use strict"; return eval("var let = 1;"); }`;
    expectVMThrows(src, "f", "SyntaxError");
  });

  it("基本求值", () => {
    const src = `function f() { return eval("1 + 2"); }`;
    expectVM(src, "f", 3);
  });

  it("别名间接调用", () => {
    const src = `function f() { var e = eval; return e("2 * 3"); }`;
    expectVM(src, "f", 6);
  });

  it("返回数组", () => {
    const src = `function f() { return eval("[1, 2, 3]"); }`;
    expectVM(src, "f", [1, 2, 3]);
  });

  it("返回函数并可调用", () => {
    const src = `function f() { var g = eval("(function () { return 7; })"); return g(); }`;
    expectVM(src, "f", 7);
  });

  it("语法错误抛出 SyntaxError", () => {
    const src = `function f() { try { eval("var ="); return "no"; } catch (e) { return e instanceof SyntaxError; } }`;
    expectVM(src, "f", true);
  });

  it("运行时错误抛出 TypeError", () => {
    const src = `function f() { try { eval("null.x"); return "no"; } catch (e) { return e instanceof TypeError; } }`;
    expectVM(src, "f", true);
  });

  it("可访问宿主全局", () => {
    const src = `function f() { return eval("typeof Object"); }`;
    expectVM(src, "f", "function");
  });

  it("直接 eval 读取当前函数的局部变量", () => {
    const src = `function f() { var x = 5; return eval("x"); }`;
    expect(runVM(src, "f")).toBe(5);
  });

  it("宽松 eval 的 var 泄漏到当前函数作用域", () => {
    const src = `function f() { eval("var q = 1"); return q; }`;
    expect(runVM(src, "f")).toBe(1);
  });

  it("严格 eval 的 var 不泄漏到外层", () => {
    const src = `function f() { "use strict"; eval("var q = 1"); return typeof q; }`;
    expectVM(src, "f", "undefined");
  });

  it("eval 返回最后一个表达式语句的完成值", () => {
    const src = `function f() { var s = ""; var o = { a: 1, b: 2 }; return eval("for (var k in o) s += k"); }`;
    expectVM(src, "f", "ab");
  });

  it("形参默认值中的 eval 声明同名 var 抛 SyntaxError", () => {
    const src = `function f() { var g = function* (a = eval("var a = 42")) {}; try { g(); return "no"; } catch (e) { return e instanceof SyntaxError; } }`;
    expectVM(src, "f", true);
  });
});
