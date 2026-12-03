import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("A 类：delete 非成员表达式", () => {
  it("delete 标识符返回 false", () => {
    const src = `function f() { var a = 1; return delete a; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("delete 非成员表达式返回 true", () => {
    const src = `function f() { return delete (1 + 2); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("delete 成员表达式仍生效", () => {
    const src = `function f(o) { return delete o.x; }`;
    expect(runVM(src, "f", [{ x: 1 }])).toBe(native(src, "f", [{ x: 1 }]));
  });

  it("delete 数组元素", () => {
    const src = `function f(a) { delete a[0]; return a.length; }`;
    expect(runVM(src, "f", [[1, 2]])).toBe(native(src, "f", [[1, 2]]));
  });
});
