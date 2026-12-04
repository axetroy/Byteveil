import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("++/-- 成员目标", () => {
  it("obj.x++ 后缀", () => {
    const src = `function f(o) { var r = o.x++; return [r, o.x]; }`;
    const args = [{ x: 5 }];
    expect(runVM(src, "f", args)).toEqual(native(src, "f", [{ x: 5 }]));
  });

  it("obj.x-- 后缀", () => {
    const src = `function f(o) { var r = o.x--; return [r, o.x]; }`;
    expect(runVM(src, "f", [{ x: 5 }])).toEqual(native(src, "f", [{ x: 5 }]));
  });

  it("++obj.x 前缀", () => {
    const src = `function f(o) { return ++o.x; }`;
    expect(runVM(src, "f", [{ x: 5 }])).toBe(native(src, "f", [{ x: 5 }]));
  });

  it("--obj.x 前缀", () => {
    const src = `function f(o) { return --o.x; }`;
    expect(runVM(src, "f", [{ x: 5 }])).toBe(native(src, "f", [{ x: 5 }]));
  });

  it("obj[k]++ 计算成员", () => {
    const src = `function f(o, k) { o[k]++; return o[k]; }`;
    expect(runVM(src, "f", [{ x: 5 }, "x"])).toBe(
      native(src, "f", [{ x: 5 }, "x"]),
    );
  });

  it("++this.x", () => {
    const src = `function f() { return ++this.x; }`;
    expect(runVM(src, "f", [], { x: 5 })).toBe(native(src, "f", [], { x: 5 }));
  });

  it("++obj.a.b 嵌套成员", () => {
    const src = `function f(o) { return ++o.a.b; }`;
    expect(runVM(src, "f", [{ a: { b: 5 } }])).toBe(
      native(src, "f", [{ a: { b: 5 } }]),
    );
  });

  it("++arr[0]", () => {
    const src = `function f(a) { return ++a[0]; }`;
    expect(runVM(src, "f", [[5]])).toBe(native(src, "f", [[5]]));
  });

  it("对象与键只求值一次", () => {
    const src = `function f() { var n = 0; var o = { get x() { return 1; }, set x(v) { n = v; } }; o.x++; return n; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
