import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVM, expectVMMatchesNative } from "./helpers.js";

describe("顶层 const 箭头函数内联", () => {
  it("确实消除了调用点 CALL 指令并保持求值顺序", () => {
    const src = `
      function f(a, b) {
        const log = [];
        const g = (x, y) => x + y;
        const r = g((log.push("a"), a), (log.push("b"), b));
        return [r, log.join("")];
      }`;
    const simple = compile(
      `function f(x) { const g = (y) => y + 1; return g(x); }`,
      { functionName: "f", sourceType: "script" },
    );
    const hasCall = simple.ir.blocks.some((block) =>
      block.instructions.some((ins) => ins.op === "call"),
    );
    expect(hasCall).toBe(false);
    expectVM(src, "f", [7, "ab"], [3, 4]);
  });

  it("实参只求值一次且从左到右", () => {
    const src = `
      function f(a) {
        let n = 0;
        const next = (x) => (n += x);
        const pair = (x, y) => x * 10 + y;
        return [pair(next(1), next(2)), n];
      }`;
    expectVMMatchesNative(src, "f", [0]);
  });

  it("读取外层绑定在每次调用时取最新值", () => {
    const src = `
      function f(x) {
        let k = 1;
        const g = (y) => y + k;
        const first = g(x);
        k = 10;
        return [first, g(x)];
      }`;
    expectVMMatchesNative(src, "f", [5]);
  });

  it("内联后 typeof 参数与外层绑定语义一致", () => {
    const src = `
      function f(x, y) {
        const g = (v) => typeof v + ":" + typeof y;
        return g(x) + ":" + typeof x;
      }`;
    expectVM(src, "f", "number:string:number", [5, "s"]);
    expectVMMatchesNative(src, "f", [null, { a: 1 }]);
    expectVMMatchesNative(src, "f", [undefined, 1]);
  });

  it("条件、逻辑与成员读取表达式内联", () => {
    const src = `
      function f(x, o, k) {
        const pick = (a, b, c) => a ? b + 1 : c - 1;
        const read = (obj, key) => obj[key] ?? 9;
        const flag = (a) => !a;
        return [pick(x, o.n, 4), read(o, k), flag(o.flag)];
      }`;
    expectVMMatchesNative(src, "f", [true, { n: 2, x: 7, flag: false }, "x"]);
    expectVMMatchesNative(src, "f", [
      false,
      { n: 2, x: undefined, flag: true },
      "x",
    ]);
  });

  it("内联箭头仍能访问外层 arguments", () => {
    const src = `
      function f(x) {
        const g = () => arguments[0] + 1;
        const h = (y) => arguments[0] + y;
        return [g(), h(x)];
      }`;
    expectVMMatchesNative(src, "f", [41]);
  });

  it("调用位于声明之前时不内联，保留 TDZ 抛错", () => {
    const src = `
      function f() {
        try {
          return g(1);
        } catch (e) {
          return e.constructor.name;
        }
        const g = (x) => x + 1;
      }`;
    expectVM(src, "f", "ReferenceError", []);
    expectVMMatchesNative(src);
  });

  it("内联体读取尚未初始化的外层 let 仍抛 ReferenceError", () => {
    const src = `
      function f(x) {
        let r;
        const g = (y) => y + later;
        try {
          r = g(x);
        } catch (e) {
          r = e.constructor.name;
        }
        let later = 5;
        return [r, g(x)];
      }`;
    expectVM(src, "f", ["ReferenceError", 7], [2]);
  });

  it("不支持的内联形态回退普通调用", () => {
    const src = `
      function f(x) {
        const def = (a = 5) => a + x;
        const rest = (a, ...r) => a + r.length;
        const block = (a) => { return a * 2; };
        const spread = (a, b) => a + b;
        const method = (a) => a + 1;
        return [def(), def(1), rest(1, 2, 3), block(x), spread(...[1, 2]), method(x, 9)];
      }`;
    expectVMMatchesNative(src, "f", [4]);
  });
});
