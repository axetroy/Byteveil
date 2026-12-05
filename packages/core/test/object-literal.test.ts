import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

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
});
