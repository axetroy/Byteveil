import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("复合赋值 / 逻辑赋值", () => {
  it("位运算复合赋值", () => {
    const src = `function f(a, b) { a &= b; a |= b; a ^= b; a <<= 1; a >>= 1; a >>>= 1; return a; }`;
    expectVM(src, "f", 0, [6, 3]);
    expectVM(src, "f", 0, [-1, 7]);
    expectVM(src, "f", 0, [0, 15]);
  });

  it("成员表达式复合赋值", () => {
    const src = `function f() { var o = { x: 1 }; o.x += 2; o.x *= 3; return o.x; }`;
    expectVM(src, "f", 9);
  });

  it("成员位运算复合赋值", () => {
    const src = `function f() { var o = { x: 3 }; o.x |= 8; o.x &= 10; return o.x; }`;
    expectVM(src, "f", 10);
  });

  it("&&= 短路", () => {
    const src = `function f(a, b) { a &&= b; return a; }`;
    expectVM(src, "f", 0, [0, 5]);
    expectVM(src, "f", 5, [3, 5]);
  });

  it("||= 短路", () => {
    const src = `function f(a, b) { a ||= b; return a; }`;
    expectVM(src, "f", 3, [3, 5]);
    expectVM(src, "f", 5, [0, 5]);
  });

  it("??= 仅 null/undefined 赋值", () => {
    const src = `function f(a, b) { a ??= b; return a; }`;
    expectVM(src, "f", 5, [null, 5]);
    expectVM(src, "f", 0, [0, 5]);
  });

  it("成员逻辑赋值只求值目标一次", () => {
    const src = `function f() { var o = { x: 0 }; var n = 0; o.x ||= (n++, 7); return [o.x, n]; }`;
    expectVM(src, "f", [7, 1]);
  });

  it("复合赋值链", () => {
    const src = `function f() { var x = 10; x += 5; x -= 3; x *= 2; x /= 4; return x; }`;
    expectVM(src, "f", 6);
  });
});
