import { describe, it } from "vitest";

import { expectVM, expectVMThrows, expectVMMatchesNative } from "./helpers.js";

describe("解构赋值目标（对象 / 数组 / 成员 / 循环）", () => {
  it("对象解构赋值到已有变量", () => {
    const src = `function f() { var a, b; ({ a, b } = { a: 1, b: 2 }); return a + b; }`;
    expectVM(src, "f", 3);
  });

  it("数组解构赋值到已有变量", () => {
    const src = `function f() { var a, b; ([a, b] = [1, 2]); return a + b; }`;
    expectVM(src, "f", 3);
  });

  it("解构赋值表达式值是 RHS", () => {
    const src = `function f() { var a, b; var r = ([a, b] = [5, 6]); return r[0] + r[1] + a + b; }`;
    expectVM(src, "f", 22);
  });

  it("对象解构带默认值", () => {
    const src = `function f() { var a; ({ a = 5 } = {}); return a; }`;
    expectVM(src, "f", 5);
  });

  it("对象解构带默认值（已有值）", () => {
    const src = `function f() { var a; ({ a = 5 } = { a: 9 }); return a; }`;
    expectVM(src, "f", 9);
  });

  it("嵌套对象解构赋值", () => {
    const src = `function f() { var o = {}; ({ x: o.p, y: o.q } = { x: 1, y: 2 }); return o.p + o.q; }`;
    expectVM(src, "f", 3);
  });

  it("嵌套数组解构赋值", () => {
    const src = `function f() { var x, y; ([[x], [y]] = [[1], [2]]); return x + y; }`;
    expectVM(src, "f", 3);
  });

  it("成员解构赋值（obj.k = rhs）", () => {
    const src = `function f() { var o = {}; ({ x: o.p } = { x: 9 }); return o.p; }`;
    expectVM(src, "f", 9);
  });

  it("计算属性键解构赋值", () => {
    const src = `function f() { var o = {}, k = "p"; ({ [k]: o.v } = { p: 7 }); return o.v; }`;
    expectVM(src, "f", 7);
  });

  it("for-of 数组解构目标（var 已声明）", () => {
    const src = `function f() { var a, b; for ([a, b] of [[1, 2], [3, 4]]) {} return a + b; }`;
    expectVM(src, "f", 7);
  });

  it("for-of 对象解构目标（var 已声明）", () => {
    const src = `function f() { var a; for ({ x: a } of [{ x: 7 }]) {} return a; }`;
    expectVM(src, "f", 7);
  });

  it("for-in 数组解构目标", () => {
    const src = `function f() { var a, b; for ([a, b] in { ab: 1 }) {} return a + b; }`;
    expectVM(src, "f", "ab");
  });

  it("for-in 解构目标写入 var", () => {
    const src = `function f() { var a, b; for ([a, b] in { x: [1, 2], y: [3, 4] }) {} return a + b; }`;
    expectVM(src, "f", "y" + "undefined");
  });

  it("for-of 成员解构目标（o.k of …）", () => {
    const src = `function f() { var o = {}; for (o.k of [3]) {} return o.k; }`;
    expectVM(src, "f", 3);
  });

  it("for-of 嵌套成员解构目标（{k: o.k} of …）", () => {
    const src = `function f() { var o = {}; for ({ k: o.k } of [{ k: 4 }]) {} return o.k; }`;
    expectVM(src, "f", 4);
  });

  it("for-of 解构默认值（var 已声明）", () => {
    const src = `function f() { var a; for ([a = 1] of [[], [5]]) {} return a; }`;
    expectVM(src, "f", 5);
  });

  it("for-of 解构 + break", () => {
    const src = `function f() { var a, b; for ([a, b] of [[1, 2], [3, 4]]) { if (a === 3) break; } return a + b; }`;
    expectVM(src, "f", 7);
  });

  it("解构赋值 rest 目标", () => {
    const src = `function f() { var a, rest; ([a, ...rest] = [1, 2, 3, 4]); return a + rest.length; }`;
    expectVM(src, "f", 4);
  });

  it("对象剩余模式解构赋值", () => {
    const src = `function f() { var a, rest; ({ a, ...rest } = { a: 1, b: 2 }); return a + rest.b; }`;
    expectVM(src, "f", 3);
  });

  it("数组解构成员目标的求值先于 IteratorStep，键转换延后到写入", () => {
    const src = `function f(){
      var log = [];
      var source = {};
      source[Symbol.iterator] = function () {
        log.push("iterator");
        return { next: function () {
          log.push("iterator-step");
          return { get done() { log.push("iterator-done"); return true; }, value: 1 };
        } };
      };
      function target() { log.push("target"); return { set q(v) { log.push("set"); } }; }
      function targetKey() { log.push("target-key"); return { toString: function () { log.push("target-key-tostring"); return "q"; } }; }
      ([target()[targetKey()]] = source);
      return log.join(",");
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("对象解构成员目标先于取值求值", () => {
    const src = `function f(){
      var log = [];
      var setter = { set q(v) { log.push("set"); } };
      var source = { get key() { log.push("get"); return 1; } };
      function target() { log.push("target"); return setter; }
      function targetKey() { log.push("target-key"); return { toString: function () { log.push("target-key-tostring"); return "q"; } }; }
      ({ key: target()[targetKey()] } = source);
      return log.join(",");
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("严格模式下解构到未声明标识符抛 ReferenceError", () => {
    const src = `function f() { "use strict"; [__bvMissing] = []; }`;
    expectVMThrows(src, "f", "ReferenceError");
  });

  it("连续解构赋值", () => {
    const src = `function f() { var a, b; ([a, b] = [1, 2]); ({ a, b } = { a: 10, b: 20 }); return a + b; }`;
    expectVM(src, "f", 30);
  });
});
