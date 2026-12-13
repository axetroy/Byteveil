import { describe, it } from "vitest";

import { expectVM, expectVMThrows } from "./helpers.js";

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

  it("实参跨过 4 个的边界（字面量取值与回退取值两条路径）", () => {
    // stTakeTop 对 ≤4 个实参用数组字面量、>4 用零原型数组，两条路径的
    // array-like 语义必须一致：长度、下标、超形参的额外实参都不能丢。
    const src = `function f(a) {
      return arguments.length + ":" + arguments[2] + ":" + arguments[4];
    }`;
    expectVM(src, "f", "4:2:undefined", [0, 1, 2, 3]);
    expectVM(src, "f", "5:2:4", [0, 1, 2, 3, 4]);
  });

  it("rest 参数跨过 4 个实参时仍完整", () => {
    const src = `function f(a, ...rest) { return rest.length + ":" + rest[3]; }`;
    expectVM(src, "f", "4:4", [0, 1, 2, 3, 4]);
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

  it("默认参数初始化器可以引用 arguments", () => {
    const src = `function f(a = arguments[2]) { return a; }`;
    expectVM(src, "f", "third", [undefined, "second", "third"]);
  });

  it("严格模式 arguments.callee 抛 TypeError", () => {
    const src = `function f() { "use strict"; return arguments.callee; }`;
    expectVMThrows(src, "f", "TypeError");
  });

  it("外层同名变量不会遮蔽内层函数的 arguments", () => {
    const src = `function f() {
      var arguments = undefined;
      return (function () { return arguments.length; })();
    }`;
    expectVM(src, "f", 0);
  });

  it("arguments 使用 Object 原型且 callee 是自有函数", () => {
    const src = `function f() {
      return Object.getPrototypeOf(arguments) === Object.prototype &&
        typeof arguments.callee === "function" &&
        Object.getOwnPropertyDescriptor(arguments, "length").configurable === true;
    }`;
    expectVM(src, "f", true);
  });
});
