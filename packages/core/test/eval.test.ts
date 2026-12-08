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

  it("eval 顶层函数声明在 eval 开始时提升", () => {
    const src = `function f() { return eval("g(); function g() { return 5; }"); }`;
    expectVM(src, "f", 5);
  });

  it("宽松 eval 的函数声明写入当前变量环境（复用同名 var）", () => {
    const src = `function f() { var g = 1; eval("function g() { return 4; }"); return typeof g; }`;
    expectVM(src, "f", "function");
  });

  it("严格 eval 的函数声明不写入外层变量环境", () => {
    // 严格 eval 有独立变量环境：同名 var 不被 eval 的函数声明覆盖。
    const src = `function f() { "use strict"; var g = 1; eval("function g() { return 4; }"); return g; }`;
    expectVM(src, "f", 1);
  });

  it("函数声明先于语句执行：var 初始化式可覆盖函数值", () => {
    const src = `function f() { return eval("var g = 1; function g() { return 2; } g"); }`;
    expectVM(src, "f", 1);
  });

  it("eval 声明的函数在 eval 执行前不可见", () => {
    // 运行时不能按名字把模块函数当成全局：声明前 typeof 仍为 undefined。
    const src = `function f() { var before = typeof g; eval("function g() { return 1; }"); return before + ":" + typeof g; }`;
    expectVM(src, "f", "undefined:function");
  });

  it("eval 声明的函数保留源码中的 name", () => {
    const src = `function f() { return eval("function g() { return 1; } g.name"); }`;
    expectVM(src, "f", "g");
  });

  it("块级函数声明仍可执行（回退宿主 eval）", () => {
    const src = `function f() { eval("{ function h() { return 6; } }"); return "ok"; }`;
    expectVM(src, "f", "ok");
  });

  it("eval 自身顶层词法声明与 var 同名抛 SyntaxError", () => {
    const src = `function f() { try { eval("let x; var x;"); return "no"; } catch (e) { return e instanceof SyntaxError; } }`;
    expectVM(src, "f", true);
  });

  it("eval 内早错在 eval 执行时抛出，而非函数调用时", () => {
    const src = `function g() { var side = 0; function f() { side = 1; eval("let x; var x;"); } try { f(); } catch (e) { return side === 1 && e instanceof SyntaxError; } return "no"; }`;
    expectVM(src, "g", true);
  });

  it("标签循环的空完成值不保留旧值", () => {
    const src = `function f() { return eval("1; l: while (false) ;"); }`;
    expectVM(src, "f", undefined);
  });

  it("形参默认值中的 eval 声明同名 var 抛 SyntaxError", () => {
    const src = `function f() { var g = function* (a = eval("var a = 42")) {}; try { g(); return "no"; } catch (e) { return e instanceof SyntaxError; } }`;
    expectVM(src, "f", true);
  });
});
