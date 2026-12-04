import { describe, expect, it } from "vitest";

import { native, runVM, runVMOptions } from "./helpers.js";

describe("M4：对象与数组字面量", () => {
  it("对象字面量", () => {
    const src = `function f() { return { a: 1, b: 2 }; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("数组字面量", () => {
    const src = `function f() { return [1, 2, 3]; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("嵌套对象 / 数组 + 计算属性访问", () => {
    const src = `function f(o, k) { return o[k]; }`;
    const arg = { a: [10, 20] };
    expect(runVMOptions(src, "f", { args: [arg, "a"] })).toEqual(
      native(src, "f", [arg, "a"]),
    );
  });

  it("计算属性键的对象字面量", () => {
    const src = `function f(k) { return { [k]: 1 }; }`;
    expect(runVMOptions(src, "f", { args: ["x"] })).toEqual(
      native(src, "f", ["x"]),
    );
  });

  it("数组空位视为 undefined", () => {
    const src = `function f() { return [1, , 3]; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});

describe("M4：this 绑定与方法调用", () => {
  it("读取 this 属性", () => {
    const src = `function f() { return this.x; }`;
    const thisArg = { x: 5 };
    expect(runVMOptions(src, "f", { thisValue: thisArg })).toBe(
      native(src, "f", [], thisArg),
    );
  });

  it("方法调用保留 this", () => {
    const src = `function f(o) { return o.getX(); }`;
    const o = { x: 7, getX: () => 0 };
    // 用普通函数（非箭头）以保留 this 语义
    const obj = {
      x: 7,
      getX: function () {
        return this.x;
      },
    };
    expect(runVMOptions(src, "f", { args: [obj] })).toBe(
      native(src, "f", [obj]),
    );
    expect(o).toBeDefined();
  });
});

describe("M4：typeof / void", () => {
  const cases: Array<[unknown, string]> = [
    [1, "number"],
    ["s", "string"],
    [true, "boolean"],
    [undefined, "undefined"],
    [null, "object"],
    [{}, "object"],
  ];

  it("typeof 与原生一致", () => {
    const src = `function f(x) { return typeof x; }`;
    for (const [value, expected] of cases) {
      expect(runVMOptions(src, "f", { args: [value] })).toBe(expected);
      expect(runVMOptions(src, "f", { args: [value] })).toBe(
        native(src, "f", [value]),
      );
    }
  });

  it("void 返回 undefined", () => {
    const src = `function f() { return void 0; }`;
    expect(runVM(src, "f")).toBeUndefined();
  });
});
