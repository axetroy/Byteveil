import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("生成器 yield* 委托", () => {
  it("委托数组", () => {
    const src = `
      function f() {
        function* g() { yield* [1, 2, 3]; }
        return [...g()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("委托字符串", () => {
    const src = `
      function f() {
        function* g() { yield* "abc"; }
        return [...g()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("委托另一个生成器", () => {
    const src = `
      function f() {
        function* h() { yield 1; yield 2; }
        function* g() { yield* h(); }
        return [...g()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("委托表达式的值为迭代器返回值", () => {
    const src = `
      function f() {
        function* h() { yield 1; return 99; }
        function* g() { var r = yield* h(); return r; }
        var it = g();
        var a = it.next();
        var b = it.next();
        return [a.value, a.done, b.value, b.done];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("委托时向内部迭代器发送值", () => {
    const src = `
      function f() {
        function* h() { var x = yield 1; return x; }
        function* g() { var r = yield* h(); return r; }
        var it = g();
        it.next();
        var b = it.next(42);
        return [b.value, b.done];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("yield* 与普通 yield 混合", () => {
    const src = `
      function f() {
        function* g() { yield 0; yield* [1, 2]; yield 3; }
        return [...g()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("委托 Set", () => {
    const src = `
      function f() {
        function* g() { yield* new Set([1, 2, 2, 3]); }
        return [...g()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("委托不可迭代值抛 TypeError", () => {
    const src = `
      function f() {
        function* g() { yield* 5; }
        try { [...g()]; return "no"; } catch (e) { return e instanceof TypeError; }
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
