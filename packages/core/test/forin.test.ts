import { describe, expect, it } from "vitest";

import { native, runVM, expectVMMatchesNative } from "./helpers.js";

describe("for...in / for...of", () => {
  it("for...in 遍历键", () => {
    const src = `function f(o) { var s = ""; for (var k in o) { s += k; } return s; }`;
    expect(runVM(src, "f", [{ a: 1, b: 2 }])).toBe(
      native(src, "f", [{ a: 1, b: 2 }]),
    );
  });

  it("for...of 遍历数组", () => {
    const src = `function f(a) { var s = 0; for (var x of a) { s += x; } return s; }`;
    expect(runVM(src, "f", [[1, 2, 3]])).toBe(native(src, "f", [[1, 2, 3]]));
  });

  it("for...of 遍历字符串", () => {
    const src = `function f(s) { var r = ""; for (var c of s) { r += c; } return r; }`;
    expect(runVM(src, "f", ["abc"])).toBe(native(src, "f", ["abc"]));
  });

  it("for...of 中 break", () => {
    const src = `function f(a) { var s = 0; for (var x of a) { if (x > 2) break; s += x; } return s; }`;
    expect(runVM(src, "f", [[1, 2, 3, 4]])).toBe(
      native(src, "f", [[1, 2, 3, 4]]),
    );
  });

  it("for...in 中 let 变量", () => {
    const src = `function f(o) { let r = 0; for (let k in o) { r += 1; } return r; }`;
    expect(runVM(src, "f", [{ a: 1, b: 2, c: 3 }])).toBe(
      native(src, "f", [{ a: 1, b: 2, c: 3 }]),
    );
  });

  it("for...of 因 throw 中断时关闭迭代器", () => {
    const src = `function f() {
      var closed = 0;
      var iterable = {};
      iterable[Symbol.iterator] = function () {
        return {
          next: function () { return { done: false, value: 1 }; },
          return: function () { closed += 1; return {}; }
        };
      };
      try { for (var x of iterable) { throw "body"; } } catch (e) {}
      return closed;
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("for...of 的 next() 抛错时不关闭迭代器", () => {
    const src = `function f() {
      var closed = 0;
      var iterable = {};
      iterable[Symbol.iterator] = function () {
        return {
          next: function () { throw "next"; },
          return: function () { closed += 1; return {}; }
        };
      };
      try { for (var x of iterable) {} } catch (e) {}
      return closed;
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("for...of 取 value 抛错时不关闭迭代器", () => {
    const src = `function f() {
      var closed = 0;
      var iterable = {};
      iterable[Symbol.iterator] = function () {
        return {
          next: function () { return { done: false, get value() { throw "value"; } }; },
          return: function () { closed += 1; return {}; }
        };
      };
      try { for (var x of iterable) {} } catch (e) {}
      return closed;
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("for...of 关闭迭代器时 return 取值/调用错误被原始异常覆盖", () => {
    const abrupt = `function f() {
      var iterable = {};
      iterable[Symbol.iterator] = function () {
        return {
          next: function () { return { done: false, value: 1 }; },
          get return() { throw "inner"; }
        };
      };
      var out = "";
      try { for (var x of iterable) { throw "body"; } } catch (e) { out = String(e); }
      return out;
    }`;
    expectVMMatchesNative(abrupt, "f");

    const nonCallable = `function f() {
      var iterable = {};
      iterable[Symbol.iterator] = function () {
        return {
          next: function () { return { done: false, value: 1 }; },
          return: 1
        };
      };
      var out = "";
      try { for (var x of iterable) { throw "body"; } } catch (e) { out = String(e); }
      return out;
    }`;
    expectVMMatchesNative(nonCallable, "f");
  });
});
