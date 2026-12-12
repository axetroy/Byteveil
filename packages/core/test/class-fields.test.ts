import { describe, it } from "vitest";

import { expectVM, expectVMMatchesNative } from "./helpers.js";

describe("类实例字段 class C { x = 1 }", () => {
  it("基本实例字段（无显式构造器）", () => {
    const src = `
      function f() {
        class C { x = 1; y = 2; }
        var c = new C();
        return c.x + c.y;
      }`;
    expectVM(src, "f", 3);
  });

  it("字段引用外层变量（闭包捕获）", () => {
    const src = `
      function f() {
        var outer = 40;
        class C { x = outer + 1; }
        return new C().x;
      }`;
    expectVM(src, "f", 41);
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
    expectVM(src, "f", 20);
  });

  it("字段引用 this（声明顺序）", () => {
    const src = `
      function f() {
        class C { a = 1; b = this.a + 1; c = this.b + 1; }
        var o = new C();
        return [o.a, o.b, o.c];
      }`;
    expectVM(src, "f", [1, 2, 3]);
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
    expectVM(src, "f", 6);
  });

  it("派生类无显式构造器 + 字段（合成 super 转发）", () => {
    const src = `
      function f() {
        class A { constructor(x) { this.x = x; } }
        class B extends A { y = 100; }
        var b = new B(7);
        return b.x + b.y;
      }`;
    expectVM(src, "f", 107);
  });

  it("无初始化器字段（x; 等价 x = undefined）", () => {
    const src = `
      function f() {
        class C { x; y = 1; }
        var c = new C();
        return [c.x, c.y];
      }`;
    expectVM(src, "f", [undefined, 1]);
  });

  it("实例字段与静态字段并存", () => {
    const src = `
      function f() {
        class C { s = 1; static t = 9; }
        return C.t + new C().s;
      }`;
    expectVM(src, "f", 10);
  });

  it("实例字段与访问器并存", () => {
    const src = `
      function f() {
        class C { base = 3; get v() { return this.base * 2; } }
        return new C().v;
      }`;
    expectVM(src, "f", 6);
  });
});

describe("字段初始化按 DefineField 定义（不走 [[Set]]）", () => {
  it("父类原型上的 setter 不被触发", () => {
    const src = `
      function f() {
        var calls = 0;
        class Super { set x(v) { calls++; } }
        class C extends Super { x = 1; }
        var c = new C();
        return [calls, c.x, Object.hasOwn(c, "x")];
      }`;
    expectVM(src, "f", [0, 1, true]);
  });

  it("原型上的不可写同名属性不阻止定义", () => {
    const src = `
      function f() {
        class Super {}
        Object.defineProperty(Super.prototype, "x", {
          value: 1, writable: false, enumerable: true, configurable: true,
        });
        class C extends Super { x = 2; }
        return new C().x;
      }`;
    expectVM(src, "f", 2);
  });

  it("字段名 __proto__ 建成普通自有属性，不改写原型", () => {
    const src = `
      function f() {
        class C { __proto__ = 42; }
        var c = new C();
        return [Object.getPrototypeOf(c) === C.prototype, c.__proto__,
                Object.hasOwn(c, "__proto__")];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("计算键字段同样按 DefineField 定义", () => {
    const src = `
      function f() {
        var key = "x";
        class Super { set x(v) { throw new Error("setter hit"); } }
        class C extends Super { [key] = 3; }
        return new C().x;
      }`;
    expectVM(src, "f", 3);
  });

  it("属性描述符与原生一致", () => {
    const src = `
      function f() {
        class C { x = 1; }
        var d = Object.getOwnPropertyDescriptor(new C(), "x");
        return [d.value, d.writable, d.enumerable, d.configurable];
      }`;
    expectVMMatchesNative(src, "f");
  });
});
