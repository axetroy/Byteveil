import { describe, expect, it } from "vitest";

import { expectVM, native, runVM } from "./helpers.js";

describe("super.x 属性读取", () => {
  it("super 读取父类 getter", () => {
    const src = `
      function f() {
        class A { get x() { return 1; } }
        class B extends A { get x() { return super.x + 1; } }
        return new B().x;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("super 读取父类方法并调用", () => {
    const src = `
      function f() {
        class A { m() { return 1; } }
        class B extends A { m() { return super.m() + 1; } }
        return new B().m();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("super 读取父类静态属性", () => {
    const src = `
      function f() {
        class A { static get x() { return 1; } }
        class B extends A { static get x() { return super.x + 1; } }
        return B.x;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("super 计算属性读取", () => {
    const src = `
      function f() {
        var k = "x";
        class A { get [k]() { return 1; } }
        class B extends A { get [k]() { return super[k] + 1; } }
        return new B()[k];
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});

describe("箭头函数 new.target（词法）", () => {
  it("箭头 new.target 取外层", () => {
    const src = `
      function f() {
        function C() { return (() => new.target)(); }
        return new C() === C;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("嵌套箭头 new.target", () => {
    const src = `
      function f() {
        function C() { return (() => (() => new.target)())(); }
        return new C() === C;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("普通函数 new.target 不受影响", () => {
    const src = `
      function f() {
        function C() { return new.target; }
        return C() === undefined;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});

describe("super() 调用", () => {
  it("箭头函数内 super() 初始化派生构造器", () => {
    const src = `
      function f() {
        let count = 0;
        class A { constructor() { count++; } }
        class B extends A { constructor() { (_ => super())(); } }
        const b = new B();
        return count + (b instanceof A ? 1 : 0);
      }`;
    expectVM(src, "f", 2);
  });

  it("派生构造器重复 super() 抛 ReferenceError", () => {
    const src = `
      function f() {
        class A {}
        class B extends A { constructor() { super(); super(); } }
        return new B();
      }`;
    expect(() => runVM(src, "f")).toThrow(ReferenceError);
  });
});
