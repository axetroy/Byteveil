import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("A 类：getter / setter", () => {
  it("对象字面量 getter", () => {
    const src = `function f() { var o = { get x() { return 42; } }; return o.x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("setter 修改闭包状态", () => {
    const src = `function f(v) { var n = 1; var o = { get x() { return n; }, set x(v) { n = v * 2; } }; o.x = v; return o.x; }`;
    expect(runVM(src, "f", [5])).toBe(native(src, "f", [5]));
  });

  it("getter 内 this", () => {
    const src = `function f() { var o = { a: 3, get x() { return this.a + 1; } }; return o.x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("计算属性名访问器", () => {
    const src = `function f(k) { var o = { get [k]() { return 7; } }; return o[k]; }`;
    expect(runVM(src, "f", ["z"])).toBe(native(src, "f", ["z"]));
  });

  it("描述符可枚举可配置", () => {
    const src = `function f() { var o = { get x() { return 1; } }; var d = Object.getOwnPropertyDescriptor(o, "x"); return [d.enumerable, d.configurable]; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("getter 与 setter 合并到同一描述符", () => {
    const src = `function f(v) { var o = { get x() { return 1; }, set x(n) { this._v = n; } }; o.x = v; var d = Object.getOwnPropertyDescriptor(o, "x"); return [typeof d.get, typeof d.set, o._v]; }`;
    expect(runVM(src, "f", [9])).toEqual(native(src, "f", [9]));
  });
});

describe("A 类：class getter / setter", () => {
  it("类实例 getter", () => {
    const src = `function f() { class C { get x() { return 42; } } return new C().x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("类 getter / setter 对", () => {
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("类访问器是真实描述符（非数据属性）", () => {
    const src = `function f() { class C { get x() { return 1; } } var d = Object.getOwnPropertyDescriptor(C.prototype, "x"); return [typeof d.get, d.enumerable, d.configurable]; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("类静态 getter", () => {
    const src = `function f() { class C { static get s() { return 7; } } return C.s; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("类静态 setter / getter", () => {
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("类 getter 捕获外部变量（闭包）", () => {
    const src = `function f() { var base = 10; class C { get x() { return base + 1; } } return new C().x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("派生类继承父类 getter", () => {
    const src = `
      function f() {
        class A { get x() { return 1; } }
        class B extends A { get y() { return this.x + 1; } }
        return new B().y;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
