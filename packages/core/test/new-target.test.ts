import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("new.target", () => {
  it("函数构造器中 new.target 为构造函数本身", () => {
    const src = `
      function f() {
        function C() { this.t = new.target; }
        var c = new C();
        return c.t === C;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("普通调用时 new.target 为 undefined", () => {
    const src = `
      function f() {
        function C() { return new.target; }
        return C();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("类构造器中 new.target 为类本身", () => {
    const src = `
      function f() {
        class C { constructor() { this.t = new.target; } }
        return new C().t === C;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("显式 super 链中 new.target 为最派生类", () => {
    const src = `
      function f() {
        class A { constructor() { this.t = new.target; } }
        class B extends A { constructor() { super(); } }
        return new B().t === B;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("默认派生构造链中 new.target 为最派生类", () => {
    const src = `
      function f() {
        class A { constructor() { this.t = new.target; } }
        class B extends A {}
        return new B().t === B;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("new.target.prototype 指向被 new 的类的原型", () => {
    const src = `
      function f() {
        function C() { this.p = new.target.prototype; }
        var c = new C();
        return c.p === C.prototype;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("普通方法中 new.target 为 undefined", () => {
    const src = `
      function f() {
        class C { m() { return new.target; } }
        return new C().m();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("new.target 区分 new 与普通调用", () => {
    const src = `
      function f() {
        function C() { this.r = new.target ? "yes" : "no"; }
        function D() { return new.target ? "yes" : "no"; }
        return [new C().r, D()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});
