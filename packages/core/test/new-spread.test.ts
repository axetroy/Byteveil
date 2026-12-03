import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("A 类：new 中的 spread", () => {
  it("new 数组展开", () => {
    const src = `function f(a) { return new Array(...a).length; }`;
    expect(runVM(src, "f", [[1, 2, 3]])).toBe(native(src, "f", [[1, 2, 3]]));
  });

  it("new 混合普通参数与 spread", () => {
    const src = `function f(a) { return new Date(2020, ...a).getFullYear(); }`;
    expect(runVM(src, "f", [[0, 1]])).toBe(native(src, "f", [[0, 1]]));
  });

  it("new 空 spread", () => {
    const src = `function f(a) { return new Array(...a).join(","); }`;
    expect(runVM(src, "f", [[]])).toBe(native(src, "f", [[]]));
  });
});
