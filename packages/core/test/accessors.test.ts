import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("getter / setter（对象字面量）", () => {
  it("getter", () => {
    const src = `function f() { var o = { get x() { return 42; } }; return o.x; }`;
    expectVM(src, "f", 42);
  });

  it("setter 修改闭包状态", () => {
    const src = `function f(v) { var n = 1; var o = { get x() { return n; }, set x(v) { n = v * 2; } }; o.x = v; return o.x; }`;
    expectVM(src, "f", 10, [5]);
  });

  it("getter 内 this", () => {
    const src = `function f() { var o = { a: 3, get x() { return this.a + 1; } }; return o.x; }`;
    expectVM(src, "f", 4);
  });

  it("计算属性名访问器", () => {
    const src = `function f(k) { var o = { get [k]() { return 7; } }; return o[k]; }`;
    expectVM(src, "f", 7, ["z"]);
  });

  it("描述符可枚举可配置", () => {
    const src = `function f() { var o = { get x() { return 1; } }; var d = Object.getOwnPropertyDescriptor(o, "x"); return [d.enumerable, d.configurable]; }`;
    expectVM(src, "f", [true, true]);
  });

  it("getter 与 setter 合并到同一描述符", () => {
    const src = `function f(v) { var o = { get x() { return 1; }, set x(n) { this._v = n; } }; o.x = v; var d = Object.getOwnPropertyDescriptor(o, "x"); return [typeof d.get, typeof d.set, o._v]; }`;
    expectVM(src, "f", ["function", "function", 9], [9]);
  });
});

describe("getter / setter（class）", () => {
  it("实例 getter", () => {
    const src = `function f() { class C { get x() { return 42; } } return new C().x; }`;
    expectVM(src, "f", 42);
  });

  it("getter / setter 对", () => {
    const src = `
      function f() {
        class C {
          constructor() { this._n = 0; }
          set n(v) { this._n = v; }
          get n() { return this._n; }
        }
        var c = new C();
        c.n = 5;
        return c.n;
      }`;
    expectVM(src, "f", 5);
  });

  it("访问器是真实描述符（非数据属性）", () => {
    const src = `function f() { class C { get x() { return 1; } } var d = Object.getOwnPropertyDescriptor(C.prototype, "x"); return [typeof d.get, d.enumerable, d.configurable]; }`;
    expectVM(src, "f", ["function", false, true]);
  });

  it("静态 getter", () => {
    const src = `function f() { class C { static get s() { return 7; } } return C.s; }`;
    expectVM(src, "f", 7);
  });

  it("静态 setter / getter", () => {
    const src = `
      function f() {
        class C {
          static _v = 0;
          static set v(n) { C._v = n; }
          static get v() { return C._v; }
        }
        C.v = 3;
        return C.v;
      }`;
    expectVM(src, "f", 3);
  });

  it("getter 捕获外部变量（闭包）", () => {
    const src = `function f() { var base = 10; class C { get x() { return base + 1; } } return new C().x; }`;
    expectVM(src, "f", 11);
  });

  it("派生类继承父类 getter", () => {
    const src = `
      function f() {
        class A { get x() { return 1; } }
        class B extends A { get y() { return this.x + 1; } }
        return new B().y;
      }`;
    expectVM(src, "f", 2);
  });
});
