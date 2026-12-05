import { describe, expect, it } from "vitest";

import { expectVM, runVM } from "./helpers.js";

describe("位运算 / instanceof / in / 逗号 / delete / do-while", () => {
  it("位运算 & | ^", () => {
    const src = `function f(a, b) { return (a & b) | (a ^ b); }`;
    expectVM(src, "f", 7, [6, 3]);
    expectVM(src, "f", 255, [0, 255]);
    expectVM(src, "f", -1, [-1, 7]);
  });

  it("移位 << >> >>>", () => {
    const src = `function f(a, b) { return (a << b) >>> 1; }`;
    expectVM(src, "f", 6, [3, 2]);
  });

  it("按位取反 ~", () => {
    const src = `function f(a) { return ~a; }`;
    expectVM(src, "f", -6, [5]);
  });

  it("instanceof", () => {
    const src = `function f(o) { return o instanceof Object; }`;
    expectVM(src, "f", true, [{ x: 1 }]);
  });

  it("in", () => {
    const src = `function f(o) { return "x" in o; }`;
    expectVM(src, "f", true, [{ x: 1 }]);
  });

  it("逗号运算符", () => {
    const src = `function f(a) { return (a, a + 1); }`;
    expectVM(src, "f", 42, [41]);
  });

  it("delete", () => {
    const src = `function f(o) { delete o.x; return o.x; }`;
    expectVM(src, "f", undefined, [{ x: 1 }]);
  });

  it("do...while", () => {
    const src = `function f(n) { var s = 0; do { s += n; n--; } while (n > 0); return s; }`;
    expectVM(src, "f", 0, [0]);
    expectVM(src, "f", 6, [3]);
    expectVM(src, "f", 15, [5]);
  });

  it("debugger 语句为空操作", () => {
    const src = `function f() { debugger; return 1; }`;
    expect(runVM(src, "f")).toBe(1);
  });
});
