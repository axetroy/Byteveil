import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("arguments 对象", () => {
  it("arguments.length", () => {
    const src = `function f() { return arguments.length; }`;
    expectVM(src, "f", 0, []);
    expectVM(src, "f", 1, [1]);
    expectVM(src, "f", 3, [1, 2, 3]);
  });

  it("arguments 索引访问", () => {
    const src = `function f() { return arguments[0]; }`;
    expectVM(src, "f", 42, [42]);
  });

  it("arguments 与形参共存", () => {
    const src = `function f(a) { return arguments[1]; }`;
    expectVM(src, "f", 2, [1, 2]);
  });

  it("遍历 arguments 求和", () => {
    const src = `
      function f() {
        var s = 0;
        for (var i = 0; i < arguments.length; i++) { s += arguments[i]; }
        return s;
      }`;
    expectVM(src, "f", 10, [1, 2, 3, 4]);
  });

  it("typeof arguments", () => {
    const src = `function f() { return typeof arguments; }`;
    expectVM(src, "f", "object");
  });

  it("箭头函数中 arguments 为词法（取外层函数）", () => {
    const src = `function f() { var g = () => { return arguments[0]; }; return g(); }`;
    expectVM(src, "f", 42, [42]);
  });
});
