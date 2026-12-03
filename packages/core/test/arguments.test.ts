import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";
import { compile } from "@byteveil/core";

describe("M4：arguments 对象", () => {
  it("arguments.length", () => {
    const src = `function f() { return arguments.length; }`;
    for (const args of [[], [1], [1, 2, 3]]) {
      expect(runVM(src, "f", args)).toBe(native(src, "f", args));
    }
  });

  it("arguments 索引访问", () => {
    const src = `function f() { return arguments[0]; }`;
    expect(runVM(src, "f", [42])).toBe(native(src, "f", [42]));
  });

  it("arguments 与形参共存", () => {
    const src = `function f(a) { return arguments[1]; }`;
    expect(runVM(src, "f", [1, 2])).toBe(native(src, "f", [1, 2]));
  });

  it("遍历 arguments 求和", () => {
    const src = `
      function f() {
        var s = 0;
        for (var i = 0; i < arguments.length; i++) { s += arguments[i]; }
        return s;
      }`;
    expect(runVM(src, "f", [1, 2, 3, 4])).toBe(native(src, "f", [1, 2, 3, 4]));
  });

  it("typeof arguments", () => {
    const src = `function f() { return typeof arguments; }`;
    expect(runVM(src, "f")).toBe("object");
  });

  it("拒绝箭头函数中的 arguments", () => {
    expect(() =>
      compile(
        `function f() { var g = () => { return arguments; }; return g; }`,
      ),
    ).toThrow(/arrow functions/);
  });
});
