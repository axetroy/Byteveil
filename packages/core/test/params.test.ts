import { describe, expect, it } from "vitest";

import { native, runVM, expectVM } from "./helpers.js";

describe("默认 / rest / 解构参数", () => {
  it("默认参数", () => {
    const src = `function f(a, b = 10) { return a + b; }`;
    expect(runVM(src, "f", [5])).toBe(native(src, "f", [5]));
    expect(runVM(src, "f", [5, 1])).toBe(native(src, "f", [5, 1]));
    expect(runVM(src, "f", [5, undefined])).toBe(
      native(src, "f", [5, undefined]),
    );
  });

  it("rest 参数", () => {
    const src = `function f(a, ...rest) { return a + rest.length; }`;
    expect(runVM(src, "f", [1, 2, 3])).toBe(native(src, "f", [1, 2, 3]));
    expect(runVM(src, "f", [1])).toBe(native(src, "f", [1]));
  });

  it("rest 参数求和", () => {
    const src = `
      function f(...xs) {
        var s = 0;
        for (var i = 0; i < xs.length; i++) { s += xs[i]; }
        return s;
      }`;
    expect(runVM(src, "f", [1, 2, 3, 4])).toBe(native(src, "f", [1, 2, 3, 4]));
  });

  it("对象解构参数", () => {
    const src = `function f({ x, y }) { return x + y; }`;
    const arg = { x: 1, y: 2 };
    expect(runVM(src, "f", [arg])).toBe(native(src, "f", [arg]));
  });

  it("对象解构 + 默认值", () => {
    const src = `function f({ x = 1, y = 2 }) { return x + y; }`;
    expect(runVM(src, "f", [{}])).toBe(native(src, "f", [{}]));
    expect(runVM(src, "f", [{ x: 5 }])).toBe(native(src, "f", [{ x: 5 }]));
  });

  it("数组解构参数", () => {
    const src = `function f([a, b]) { return a + b; }`;
    expect(runVM(src, "f", [[1, 2]])).toBe(native(src, "f", [[1, 2]]));
  });

  it("数组解构 + 默认值", () => {
    const src = `function f([a = 1, b = 2]) { return a + b; }`;
    expect(runVM(src, "f", [[]])).toBe(native(src, "f", [[]]));
  });

  it("混合参数", () => {
    const src = `function f(a, { b }, ...rest) { return a + b + rest.length; }`;
    expect(runVM(src, "f", [1, { b: 2 }, 3, 4])).toBe(
      native(src, "f", [1, { b: 2 }, 3, 4]),
    );
  });

  it("默认参数引用外层变量", () => {
    const src = `
      function f() {
        var x = 10;
        function g(a = x) { return a; }
        return g();
      }`;
    expectVM(src, "f", 10);
  });
});
