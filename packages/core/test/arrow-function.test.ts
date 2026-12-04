import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("箭头函数词法 this / arguments", () => {
  it("this 取外层函数 this", () => {
    const src = `function f() { return (() => this)(); }`;
    const thisArg = { tag: 1 };
    expect(runVM(src, "f", [], thisArg)).toBe(native(src, "f", [], thisArg));
  });

  it("this 不受箭头调用方式影响", () => {
    const src = `function f() { var g = () => this; return g.call({ tag: 9 }); }`;
    const thisArg = { tag: 2 };
    expect(runVM(src, "f", [], thisArg)).toBe(native(src, "f", [], thisArg));
  });

  it("嵌套箭头 this 仍为最外层 this", () => {
    const src = `function f() { return (() => (() => this)())(); }`;
    const thisArg = { tag: 3 };
    expect(runVM(src, "f", [], thisArg)).toBe(native(src, "f", [], thisArg));
  });

  it("箭头内普通函数仍有自己的 this", () => {
    const src = `function f() { function g() { return (() => this)(); } return g.call({ tag: 9 }).tag; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("arguments 取外层函数 arguments", () => {
    const src = `function f(a) { return (() => arguments[0])(); }`;
    expect(runVM(src, "f", [42])).toBe(native(src, "f", [42]));
  });

  it("arguments 经 call 间接调用仍为词法", () => {
    const src = `function f() { var g = () => { return arguments[0]; }; return g.call({ tag: 9 }, 42); }`;
    expect(runVM(src, "f", [7])).toBe(native(src, "f", [7]));
  });

  it("typeof arguments 为 object", () => {
    const src = `function f() { return (() => typeof arguments)(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("箭头函数 this 与 self 一致", () => {
    const src = `function f() { var self = this; return (() => self === this)(); }`;
    const thisArg = { tag: 4 };
    expect(runVM(src, "f", [], thisArg)).toBe(native(src, "f", [], thisArg));
  });
});
