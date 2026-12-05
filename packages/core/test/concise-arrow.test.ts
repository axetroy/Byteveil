import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("简洁体箭头函数", () => {
  it("单参数表达式体", () => {
    const src = `function f() { var g = x => x + 1; return g(2); }`;
    expectVM(src, "f", 3);
  });

  it("多参数与对象字面量结果", () => {
    const src = `function f(a, b) { var g = (x, y) => ({ x: x, y: y }); return g(a, b).x + g(a, b).y; }`;
    expectVM(src, "f", 5, [2, 3]);
  });

  it("条件表达式体", () => {
    const src = `function f(n) { var g = x => x > 0 ? x : -x; return g(n); }`;
    expectVM(src, "f", 5, [-5]);
  });

  it("嵌套箭头（柯里化）", () => {
    const src = `function f(a) { var g = x => y => x + y; return g(a)(3); }`;
    expectVM(src, "f", 7, [4]);
  });

  it("闭包捕获局部变量", () => {
    const src = `function f(a) { var n = 10; var g = x => x + n; return g(a); }`;
    expectVM(src, "f", 15, [5]);
  });
});
