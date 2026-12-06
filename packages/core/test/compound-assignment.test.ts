import { describe, it } from "vitest";

import { expectVM, expectVMThrows } from "./helpers.js";

describe("复合赋值 / 逻辑赋值", () => {
  it("位运算复合赋值", () => {
    const src = `function f(a, b) { a &= b; a |= b; a ^= b; a <<= 1; a >>= 1; a >>>= 1; return a; }`;
    expectVM(src, "f", 0, [6, 3]);
    expectVM(src, "f", 0, [-1, 7]);
    expectVM(src, "f", 0, [0, 15]);
  });

  it("成员表达式复合赋值", () => {
    const src = `function f() { var o = { x: 1 }; o.x += 2; o.x *= 3; return o.x; }`;
    expectVM(src, "f", 9);
  });

  it("成员位运算复合赋值", () => {
    const src = `function f() { var o = { x: 3 }; o.x |= 8; o.x &= 10; return o.x; }`;
    expectVM(src, "f", 10);
  });

  it("&&= 短路", () => {
    const src = `function f(a, b) { a &&= b; return a; }`;
    expectVM(src, "f", 0, [0, 5]);
    expectVM(src, "f", 5, [3, 5]);
  });

  it("||= 短路", () => {
    const src = `function f(a, b) { a ||= b; return a; }`;
    expectVM(src, "f", 3, [3, 5]);
    expectVM(src, "f", 5, [0, 5]);
  });

  it("??= 仅 null/undefined 赋值", () => {
    const src = `function f(a, b) { a ??= b; return a; }`;
    expectVM(src, "f", 5, [null, 5]);
    expectVM(src, "f", 0, [0, 5]);
  });

  it("成员逻辑赋值只求值目标一次", () => {
    const src = `function f() { var o = { x: 0 }; var n = 0; o.x ||= (n++, 7); return [o.x, n]; }`;
    expectVM(src, "f", [7, 1]);
  });

  it("复合赋值链", () => {
    const src = `function f() { var x = 10; x += 5; x -= 3; x *= 2; x /= 4; return x; }`;
    expectVM(src, "f", 6);
  });

  it("未解析标识符复合赋值抛 ReferenceError", () => {
    // 复合赋值的 GetValue 对未解析引用始终抛 ReferenceError（松散模式亦然）。
    expectVMThrows(`function f() { x += 1; }`, "f", "ReferenceError");
    expectVMThrows(`function f() { x *= 1; }`, "f", "ReferenceError");
  });

  it("未解析标识符逻辑赋值抛 ReferenceError", () => {
    // &&= / ||= / ??= 先取当前值，未解析引用同样抛 ReferenceError。
    expectVMThrows(`function f() { x &&= 1; }`, "f", "ReferenceError");
    expectVMThrows(`function f() { x ||= 1; }`, "f", "ReferenceError");
    expectVMThrows(`function f() { x ??= 1; }`, "f", "ReferenceError");
  });

  it("成员复合赋值 null 基对象先校验再转换键", () => {
    // base 为 null 时须在 ToPropertyKey 之前抛 TypeError，而不是先求键的值。
    const src = `
      function f() {
        var base = null;
        var key = { toString: function() { throw new Error("key"); } };
        base[key] %= 1;
      }`;
    expectVMThrows(src, "f", "TypeError");
  });

  it("逻辑赋值成员表达式不遗留多余栈值", () => {
    // 赋值结果须只保留一个，不干扰后续函数调用的参数与接收者。
    const src = `
      function f() {
        var count = 0;
        var obj = {};
        function incr() { return ++count; }
        function id(v) { return v; }
        function key() { return 2; }
        obj[key()] = 1;
        var r = obj[key()] &&= incr();
        var z = id(5);
        return [r, obj[2], count, z];
      }`;
    expectVM(src, "f", [1, 1, 1, 5]);
  });

  it("空值合并用作计算属性键不遗留多余栈值", () => {
    // `o[x ?? 1]` 等嵌套位置须只保留一个结果，否则会以错误对象取值。
    const src = `
      function f() {
        var x;
        var o = { 1: 5, m() { return 7; } };
        return [o[x ?? 1], o[x ?? "m"]()];
      }`;
    expectVM(src, "f", [5, 7]);
  });
});
