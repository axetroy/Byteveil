import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("箭头函数词法 this / arguments", () => {
  it("this 取外层函数 this", () => {
    const src = `function f() { return (() => this)(); }`;
    const thisArg = { tag: 1 };
    expectVM(src, "f", thisArg, [], thisArg);
  });

  it("this 不受箭头调用方式影响", () => {
    const src = `function f() { var g = () => this; return g.call({ tag: 9 }).tag; }`;
    const thisArg = { tag: 2 };
    expectVM(src, "f", 2, [], thisArg);
  });

  it("嵌套箭头 this 仍为最外层 this", () => {
    const src = `function f() { return (() => (() => this)())(); }`;
    const thisArg = { tag: 3 };
    expectVM(src, "f", thisArg, [], thisArg);
  });

  it("箭头内普通函数仍有自己的 this", () => {
    const src = `function f() { function g() { return (() => this)(); } return g.call({ tag: 9 }).tag; }`;
    expectVM(src, "f", 9);
  });

  it("arguments 取外层函数 arguments", () => {
    const src = `function f(a) { return (() => arguments[0])(); }`;
    expectVM(src, "f", 42, [42]);
  });

  it("arguments 经 call 间接调用仍为词法", () => {
    const src = `function f() { var g = () => { return arguments[0]; }; return g.call({ tag: 9 }, 42); }`;
    expectVM(src, "f", 7, [7]);
  });

  it("typeof arguments 为 object", () => {
    const src = `function f() { return (() => typeof arguments)(); }`;
    expectVM(src, "f", "object");
  });

  it("箭头函数 this 与 self 一致", () => {
    const src = `function f() { var self = this; return (() => self === this)(); }`;
    const thisArg = { tag: 4 };
    expectVM(src, "f", true, [], thisArg);
  });

  it("匿名函数按绑定 / 属性 / 默认值推导 name", () => {
    expectVM(
      `function f() { var arrow = () => {}; return arrow.name; }`,
      "f",
      "arrow",
    );
    expectVM(
      `function f() { var o = { m: () => {} }; return o.m.name; }`,
      "f",
      "m",
    );
    expectVM(
      `function f() { var fn = function() {}; return fn.name; }`,
      "f",
      "fn",
    );
    expectVM(
      `function f() { var g = ([arrow = () => {}]) => arrow.name; return g([]); }`,
      "f",
      "arrow",
    );
    expectVM(`function f() { var C = class {}; return C.name; }`, "f", "C");
  });
});
