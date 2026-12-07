import { describe, expect, it } from "vitest";

import { expectVM, expectVMThrows, runVM } from "./helpers.js";

// eval 作为宿主函数原样调用（间接 eval，按宿主全局作用域求值）。
// 其动态生成的代码本身无法被虚拟化，这里只验证宿主 passthrough 语义。
describe("eval（宿主原样调用）", () => {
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

  it("按宿主全局作用域求值，不读取 VM 局部变量", () => {
    // 宿主 passthrough 为间接 eval：无法访问 VM 局部绑定，按全局求值抛 ReferenceError。
    const src = `function f() { var x = 5; try { eval("x"); return "no"; } catch (e) { return e instanceof ReferenceError; } }`;
    expect(runVM(src, "f")).toBe(true);
  });
});
