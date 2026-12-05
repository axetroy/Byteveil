import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("闭包：共享可变状态", () => {
  it("计数器闭包连续调用", () => {
    const src = `
      function f() {
        var n = 0;
        function inc() { n += 1; return n; }
        return [inc(), inc(), inc()];
      }`;
    expectVM(src, "f", [1, 2, 3]);
  });

  it("多个闭包共享同一变量", () => {
    const src = `
      function f() {
        var n = 0;
        function inc() { n += 1; return n; }
        function get() { return n; }
        inc(); inc();
        return get();
      }`;
    expectVM(src, "f", 2);
  });

  it("捕获参数", () => {
    const src = `
      function f(x) {
        function g() { return x; }
        return g();
      }`;
    expectVM(src, "f", 5, [5]);
  });

  it("多层嵌套闭包", () => {
    const src = `
      function f() {
        var a = 1;
        function g() {
          var b = 2;
          function h() { return a + b; }
          return h();
        }
        return g();
      }`;
    expectVM(src, "f", 3);
  });

  it("函数表达式闭包", () => {
    const src = `
      function f() {
        var n = 0;
        var inc = function () { n += 1; return n; };
        return inc();
      }`;
    expectVM(src, "f", 1);
  });

  it("闭包作为返回值被再次调用", () => {
    const src = `
      function f() {
        var n = 10;
        function make() { return function () { n += 5; return n; }; }
        var g = make();
        return [g(), g()];
      }`;
    expectVM(src, "f", [15, 20]);
  });

  it("var 循环变量共享", () => {
    const src = `
      function f() {
        var r = [];
        for (var i = 0; i < 3; i++) { r.push(() => i); }
        return r.map(g => g());
      }`;
    expectVM(src, "f", [3, 3, 3]);
  });

  it("递归（斐波那契）", () => {
    const src = `
      function f() {
        function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
        return fib(10);
      }`;
    expectVM(src, "f", 55);
  });
});
