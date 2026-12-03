import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("类实例字段 class C { x = 1 }", () => {
  it("基本实例字段（无显式构造器）", () => {
    const src = `
      function f() {
        class C { x = 1; y = 2; }
        var c = new C();
        return c.x + c.y;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("字段引用外层变量（闭包捕获）", () => {
    const src = `
      function f() {
        var outer = 40;
        class C { x = outer + 1; }
        return new C().x;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("字段被方法读取", () => {
    const src = `
      function f() {
        class C {
          x = 10;
          double() { return this.x * 2; }
        }
        return new C().double();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("字段引用 this（声明顺序）", () => {
    const src = `
      function f() {
        class C { a = 1; b = this.a + 1; c = this.b + 1; }
        var o = new C();
        return [o.a, o.b, o.c];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("派生类字段（super 之后初始化）", () => {
    const src = `
      function f() {
        class A { constructor() { this.base = 1; } }
        class B extends A {
          extra = 5;
          total() { return this.base + this.extra; }
        }
        return new B().total();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("派生类无显式构造器 + 字段（合成 super 转发）", () => {
    const src = `
      function f() {
        class A { constructor(x) { this.x = x; } }
        class B extends A { y = 100; }
        var b = new B(7);
        return b.x + b.y;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("无初始化器字段（x; 等价 x = undefined）", () => {
    const src = `
      function f() {
        class C { x; y = 1; }
        var c = new C();
        return [c.x, c.y];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("实例字段与静态字段并存", () => {
    const src = `
      function f() {
        class C { s = 1; static t = 9; }
        return C.t + new C().s;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("实例字段与访问器并存", () => {
    const src = `
      function f() {
        class C { base = 3; get v() { return this.base * 2; } }
        return new C().v;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
