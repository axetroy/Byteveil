import { describe, expect, it } from "vitest";

import { applyEdits } from "@byteveil/core/advanced";

describe("applyEdits", () => {
  it("应用单处替换", () => {
    expect(
      applyEdits("abcXYZdef", [{ start: 3, end: 6, replacement: "Q" }]),
    ).toBe("abcQdef");
  });

  it("应用多处不重叠替换（乱序输入）", () => {
    const src = "one two three";
    const edits = [
      { start: 8, end: 13, replacement: "3" },
      { start: 0, end: 3, replacement: "1" },
    ];
    expect(applyEdits(src, edits)).toBe("1 two 3");
  });

  it("空编辑返回原文", () => {
    expect(applyEdits("x", [])).toBe("x");
  });

  it("拒绝重叠编辑", () => {
    expect(() =>
      applyEdits("abcdef", [
        { start: 0, end: 3, replacement: "a" },
        { start: 2, end: 5, replacement: "b" },
      ]),
    ).toThrow(/overlap/);
  });

  it("拒绝非法范围", () => {
    expect(() =>
      applyEdits("abc", [{ start: 0, end: 9, replacement: "x" }]),
    ).toThrow(/非法/);
  });
});
