import { describe, it } from "vitest";

import { expectVM, expectVMThrows } from "./helpers.js";

describe("对象与数组字面量", () => {
  it("对象字面量", () => {
    const src = `function f() { return { a: 1, b: 2 }; }`;
    expectVM(src, "f", { a: 1, b: 2 });
  });

  it("数组字面量", () => {
    const src = `function f() { return [1, 2, 3]; }`;
    expectVM(src, "f", [1, 2, 3]);
  });

  it("嵌套对象 / 数组 + 计算属性访问", () => {
    const src = `function f(o, k) { return o[k]; }`;
    expectVM(src, "f", [10, 20], [{ a: [10, 20] }, "a"]);
  });

  it("计算属性键的对象字面量", () => {
    const src = `function f(k) { return { [k]: 1 }; }`;
    expectVM(src, "f", { x: 1 }, ["x"]);
  });

  it("数组空位视为 undefined", () => {
    const src = `function f() { return [1, , 3]; }`;
    expectVM(src, "f", [1, undefined, 3]);
  });

  it("对象展开", () => {
    const src = `function f() { return { ...{ a: 1 }, b: 2 }; }`;
    expectVM(src, "f", { a: 1, b: 2 });
  });

  it("对象方法简写没有自有 prototype 且不可构造", () => {
    expectVM(
      `function f() { const m = { method() {} }.method; return Object.prototype.hasOwnProperty.call(m, "prototype"); }`,
      "f",
      false,
    );
    expectVMThrows(
      `function f() { const m = { method() {} }.method; return new m(); }`,
      "f",
      "TypeError",
    );
  });

  it("访问器后同名数据属性不会触发 setter", () => {
    const src = `"use strict";
      function f() {
        let hit = false;
        const o = { get x() { hit = true; return 1; }, x: 2 };
        return o.x === 2 && hit === false;
      }`;
    expectVM(src, "f", true);
  });
});
