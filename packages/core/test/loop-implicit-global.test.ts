import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("A 类：隐式全局循环变量", () => {
  it("for-in 未声明变量写全局", () => {
    delete (globalThis as Record<string, unknown>).bvForIn;
    const src = `function f(o) { var s = ""; for (bvForIn in o) { s += bvForIn; } return s; }`;
    const expected = native(src, "f", [{ a: 1, b: 2 }]);
    delete (globalThis as Record<string, unknown>).bvForIn;
    expect(runVM(src, "f", [{ a: 1, b: 2 }])).toBe(expected);
  });

  it("for-of 未声明变量写全局", () => {
    delete (globalThis as Record<string, unknown>).bvForOf;
    const src = `function f(a) { var s = 0; for (bvForOf of a) { s += bvForOf; } return s; }`;
    const expected = native(src, "f", [[1, 2, 3]]);
    delete (globalThis as Record<string, unknown>).bvForOf;
    expect(runVM(src, "f", [[1, 2, 3]])).toBe(expected);
  });
});
