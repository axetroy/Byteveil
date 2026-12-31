import { describe, expect, it } from "vitest";

import { native, runVM, expectVMMatchesNative } from "./helpers.js";

describe("for...in / for...of", () => {
  it("for...in 遍历键", () => {
    const src = `function f(o) { var s = ""; for (var k in o) { s += k; } return s; }`;
    expect(runVM(src, "f", [{ a: 1, b: 2 }])).toBe(
      native(src, "f", [{ a: 1, b: 2 }]),
    );
  });

  it("for...in 枚举原型链属性并保持自身在前", () => {
    const src = `function f(){
      var proto = { p4: 4 };
      var o = { p1: 1, p2: 2, p3: 3 };
      Object.setPrototypeOf(o, proto);
      var keys = [];
      for (var k in o) keys.push(k);
      return keys.join(",");
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("for...in 对 null / undefined 不抛错", () => {
    const src = `function f(){
      var n = 0;
      for (var k in null) n += 1;
      for (var j in undefined) n += 1;
      return n;
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("for...in 跳过枚举期间已删除的键", () => {
    const src = `function f(){
      var o = { aa: 1, ba: 2, ca: 3 };
      var out = "";
      for (var k in o) {
        delete o.ba;
        out += k + String(o[k]);
      }
      return out;
    }`;
    expectVMMatchesNative(src, "f");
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

  it("循环体重复 var 声明不会覆盖循环变量", () => {
    const src = `function f() {
      var seen = 0;
      for (var x of [99]) { var x; seen = x; }
      return seen;
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("for...of 只在 prologue 读取一次 next", () => {
    const src = `function f() {
      var loads = 0;
      var iterator = {};
      Object.defineProperty(iterator, "next", {
        get: function () { loads += 1; return function () { return { done: true }; }; }
      });
      var iterable = {};
      iterable[Symbol.iterator] = function () { return iterator; };
      for (var x of iterable) {}
      return loads;
    }`;
    expectVMMatchesNative(src, "f");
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

  it("for...of 的 next() 返回非对象时抛 TypeError", () => {
    const src = `function f(){
      var iterable = {};
      iterable[Symbol.iterator] = function () { return { next: function () { return 1; } }; };
      try { for (var x of iterable) {} return "no"; } catch (e) { return e instanceof TypeError; }
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("rest 嵌套解构抛错且迭代器已耗尽时不关闭", () => {
    const src = `function f(){
      var nextCount = 0, returnCount = 0, iterable = {};
      var iterator = {
        next: function () { nextCount += 1; return { done: true }; },
        return: function () { returnCount += 1; }
      };
      iterable[Symbol.iterator] = function () { return iterator; };
      var thrower = function () { throw new Error("boom"); };
      try { [...[...{}[thrower()]]] = iterable; } catch (e) {}
      return [nextCount, returnCount];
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

  it("let/const 循环变量每轮迭代使用独立绑定", () => {
    for (const kind of ["let", "const"]) {
      const src = `function f() {
        var fs = [];
        for (${kind} x of [1, 2, 3]) { fs.push(function () { return x; }); }
        return fs.map(function (g) { return g(); }).join(',');
      }`;
      expectVMMatchesNative(src, "f");
    }
    // var 是函数作用域，闭包共享同一个绑定。
    const varSrc = `function f() {
      var fs = [];
      for (var x of [1, 2, 3]) { fs.push(function () { return x; }); }
      return fs.map(function (g) { return g(); }).join(',');
    }`;
    expectVMMatchesNative(varSrc, "f");
  });

  it("标签 continue 跳出 for...of 时关闭迭代器", () => {
    const src = `function f() {
      var started = 0, closed = 0, iterations = 0;
      var iterable = {};
      iterable[Symbol.iterator] = function () {
        return {
          next: function () { started += 1; return { done: false, value: null }; },
          return: function () { closed += 1; return {}; }
        };
      };
      L: do {
        for (var x of iterable) { iterations += 1; continue L; }
      } while (false);
      return [started, closed, iterations];
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("finally 内的 throw 只执行一次 finally", () => {
    const src = `function f() {
      var i = 0, error = new Error("x");
      try { for (var x of [1]) { try {} finally { i += 1; throw error; } } }
      catch (e) {}
      return i;
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("解构中的 return 完成传播迭代器关闭错误", () => {
    const src = `function f() {
      var closed = 0;
      var iterator = {
        next: function () { return { value: 1, done: false }; },
        return: function () { closed += 1; throw new Error("close"); }
      };
      var iterable = {};
      iterable[Symbol.iterator] = function () { return iterator; };
      function* g() { for ([{}[(yield 1)]] of [iterable]) {} }
      var it = g(); it.next();
      try { it.return(); return "no-throw"; }
      catch (e) { return [e.message, closed]; }
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("解构中 next() 抛错不关闭迭代器", () => {
    const src = `function f() {
      var closed = 0;
      var iterator = {
        next: function () { throw new Error("next"); },
        return: function () { closed += 1; return {}; }
      };
      var iterable = {};
      iterable[Symbol.iterator] = function () { return iterator; };
      try { for ([x] of [iterable]) {} } catch (e) {}
      return closed;
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("for-in 自身不可枚举属性遮蔽原型同名可枚举属性", () => {
    const src = `function f(proto, own) {
      const o = Object.create(proto);
      Object.defineProperty(o, "x", { value: own, enumerable: false, configurable: true });
      const keys = [];
      for (const k in o) keys.push(k);
      return keys.join(",");
    }`;
    expectVMMatchesNative(src, "f", [{ x: 1, p: 2 }, 9]);
    expectVMMatchesNative(src, "f", [{ p: 2 }, 9]);
  });

  it("for-in 枚举顺序 / 原型链去重 / Proxy 陷阱与原始值一致", () => {
    expectVMMatchesNative(
      `function f() {
        const proto = { b: 1, x: 2 };
        const o = Object.create(proto);
        o.a = 1;
        o.b = 3;
        const keys = [];
        for (const k in o) keys.push(k);
        return keys.join(",");
      }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() {
        let ownKeys = 0;
        let descs = 0;
        const p = new Proxy({ a: 1, b: 2 }, {
          ownKeys(t) { ownKeys++; return ["b", "a", "c"]; },
          getOwnPropertyDescriptor(t, k) {
            descs++;
            return Object.prototype.hasOwnProperty.call(t, k)
              ? { value: t[k], enumerable: true, configurable: true }
              : undefined;
          },
        });
        const keys = [];
        for (const k in p) keys.push(k);
        return [keys.join(","), ownKeys, descs];
      }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f(v) {
        const keys = [];
        for (const k in v) keys.push(k);
        return keys.join(",");
      }`,
      "f",
      ["abc"],
    );
    expectVMMatchesNative(
      `function f(v) {
        const keys = [];
        for (const k in v) keys.push(k);
        return keys.join(",");
      }`,
      "f",
      [42],
    );
  });
});
