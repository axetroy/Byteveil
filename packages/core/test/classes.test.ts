import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVM, expectVMMatchesNative } from "./helpers.js";

describe("类与构造调用", () => {
  it("构造函数与方法", () => {
    const src = `
      function f() {
        class C {
          constructor(x) { this.x = x; }
          get() { return this.x; }
        }
        var c = new C(5);
        return c.get();
      }`;
    expectVM(src, "f", 5);
  });

  it("多个方法 + this 调用", () => {
    const src = `
      function f() {
        class Counter {
          constructor() { this.n = 0; }
          inc() { this.n = this.n + 1; return this.n; }
          add(k) { this.n = this.n + k; return this.n; }
        }
        var c = new Counter();
        c.inc();
        return c.add(10);
      }`;
    expectVM(src, "f", 11);
  });

  it("类表达式", () => {
    const src = `
      function f() {
        var C = class {
          constructor(x) { this.x = x; }
        };
        var c = new C(3);
        return c.x;
      }`;
    expectVM(src, "f", 3);
  });

  it("实例 / 静态方法不可枚举且可写可配置", () => {
    const src = `
      function f() {
        class C {
          m() { return 1; }
          static s() { return 2; }
        }
        var a = Object.getOwnPropertyDescriptor(C.prototype, "m");
        var b = Object.getOwnPropertyDescriptor(C, "s");
        return [a.enumerable, a.writable, a.configurable,
                b.enumerable, b.writable, b.configurable];
      }`;
    expectVM(src, "f", [false, true, true, false, true, true]);
  });

  it("无构造函数", () => {
    const src = `
      function f() {
        class C {}
        var c = new C();
        return typeof c;
      }`;
    expectVM(src, "f", "object");
  });

  it("构造函数默认 / rest 参数", () => {
    const src = `
      function f() {
        class C {
          constructor(a, b = 10, ...rest) { this.sum = a + b + rest.length; }
        }
        return new C(1, 2, 3, 4).sum;
      }`;
    expectVM(src, "f", 5);
  });

  it("方法捕获外部变量（闭包）", () => {
    const src = `
      function f() {
        var base = 100;
        class C {
          get() { return base + this.x; }
          constructor(x) { this.x = x; }
        }
        return new C(5).get();
      }`;
    expectVM(src, "f", 105);
  });

  it("支持静态方法", () => {
    expect(() =>
      compile(`function f(){ class C { static m() {} } }`),
    ).not.toThrow();
  });
});

describe("继承 extends / super", () => {
  it("派生类调用父构造并继承方法", () => {
    const src = `
      function f() {
        class A {
          constructor(x) { this.x = x; }
          get() { return this.x; }
        }
        class B extends A {
          constructor(x) { super(x + 1); this.y = 2; }
          sum() { return this.get() + this.y; }
        }
        return new B(5).sum();
      }`;
    expectVM(src, "f", 8);
  });

  it("super 方法调用", () => {
    const src = `
      function f() {
        class A {
          m() { return 1; }
        }
        class B extends A {
          m() { return super.m() + 1; }
        }
        return new B().m();
      }`;
    expectVM(src, "f", 2);
  });

  it("派生类无显式构造时默认转发参数", () => {
    const src = `
      function f() {
        class A {
          constructor(x) { this.x = x; }
        }
        class B extends A {}
        return new B(7).x;
      }`;
    expectVM(src, "f", 7);
  });

  it("静态继承", () => {
    const src = `
      function f() {
        class A {
          static s() { return 10; }
        }
        class B extends A {
          static s() { return super.s() + 5; }
        }
        return B.s();
      }`;
    expectVM(src, "f", 15);
  });

  it("继承链 instanceof", () => {
    const src = `
      function f() {
        class A {}
        class B extends A {}
        var b = new B();
        return (b instanceof A) && (b instanceof B);
      }`;
    expectVM(src, "f", true);
  });

  it("super 属性读取", () => {
    const src = `
      function f() {
        class A {
          constructor() { this.v = 3; }
        }
        class B extends A {
          constructor() { super(); this.w = super.v; }
        }
        return new B().w;
      }`;
    // super.v 读取原型链（v 是实例自有属性，原型上无 v → undefined）。
    expectVM(src, "f", undefined);
  });

  it("派生类继承内置构造器 Map", () => {
    const src = `
      function f() {
        class C extends Map {
          constructor() { super(); this.set("a", 1); }
        }
        var c = new C();
        return [c instanceof Map, c instanceof C, c.size, c.get("a")];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("派生类继承内置构造器 Array", () => {
    const src = `
      function f() {
        class C extends Array {
          constructor() { super(1, 2, 3); }
        }
        var c = new C();
        return [c instanceof Array, c.length, c[0], c[2]];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("派生类无显式构造器继承内置构造器", () => {
    const src = `
      function f() {
        class C extends Set {}
        var c = new C();
        c.add(1);
        return [c instanceof Set, c.size];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("多层派生类构造链传播 this 与 new.target", () => {
    const src = `
      function f() {
        class A { constructor() { this.a = 1; } }
        class B extends A { constructor() { super(); this.b = 2; } }
        class C extends B {
          constructor() { super(); this.c = this.a + this.b; }
        }
        var c = new C();
        return [c.a, c.b, c.c, c instanceof A, c instanceof B];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("派生类继承内置构造器并添加字段", () => {
    const src = `
      function f() {
        class C extends Map {
          constructor() { super(); this.extra = 7; }
        }
        var c = new C();
        return [c.extra, c instanceof Map, c.constructor === C];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("类构造器作为普通函数调用抛 TypeError 且不执行构造器", () => {
    // 与原生一致：不带 new 调用类构造器抛 TypeError，且不进入构造器体。
    const src = `
      function f() {
        var calls = 0;
        class A { constructor() { calls++; } }
        class B extends A {}
        try { B(); } catch (e) { return [e instanceof TypeError, calls]; }
        return ["no throw", calls];
      }`;
    expectVMMatchesNative(src, "f");
    expectVM(src, "f", [true, 0]);
  });

  it("extends null 的原型与构造器父级", () => {
    const src = `
      function f() {
        class Foo extends null {}
        return [
          Object.getPrototypeOf(Foo.prototype),
          Object.getPrototypeOf(Foo.prototype.constructor) === Function.prototype,
          Foo === Foo.prototype.constructor,
        ];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("super 读取 null 原型的 home 抛 TypeError", () => {
    const src = `
      function f() {
        var caught;
        var obj = { method() { try { super.x; } catch (e) { caught = e; } } };
        Object.setPrototypeOf(obj, null);
        obj.method();
        return [typeof caught, caught instanceof TypeError];
      }`;
    expectVMMatchesNative(src, "f");
  });

  it("继承非构造器（生成器 / 异步函数）抛 TypeError", () => {
    for (const decl of ["function* fn() {}", "async function fn() {}"]) {
      const src = `function f() {
        ${decl}
        try { class A extends fn {} return "no-throw"; }
        catch (e) { return e.constructor.name; }
      }`;
      expectVMMatchesNative(src, "f");
    }
  });

  it("派生构造器返回原始值的 TypeError 不可被体内 try/catch 捕获", () => {
    const src = `function f() {
      class C extends class {} {
        constructor() {
          super();
          try { return 0; } catch (e) { return; }
        }
      }
      try { new C(); return "no-throw"; }
      catch (e) { return e.constructor.name; }
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("派生构造器可返回对象或 undefined", () => {
    const obj = `function f() {
      class C extends class {} { constructor() { super(); return { x: 1 }; } }
      return new C().x;
    }`;
    expectVMMatchesNative(obj, "f");
    const undef = `function f() {
      class C extends class {} { constructor() { super(); } }
      return typeof new C();
    }`;
    expectVMMatchesNative(undef, "f");
  });

  it("类方法与访问器是非构造器（没有 prototype）", () => {
    const src = `function f() {
      class C {
        method() { return 1; }
        static staticMethod() { return 2; }
        get x() { return 3; }
        set x(v) {}
      }
      var m = Object.getOwnPropertyDescriptor(C.prototype, "method");
      var g = Object.getOwnPropertyDescriptor(C.prototype, "x");
      var s = Object.getOwnPropertyDescriptor(C.prototype, "x");
      return [
        "prototype" in m.value,
        "prototype" in C.staticMethod,
        "prototype" in g.get,
        "prototype" in s.set,
        new C().method(),
        C.staticMethod(),
      ];
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("继承被投毒 prototype 的非构造器先抛 TypeError", () => {
    const src = `function f() {
      var bound = (function* () {}).bind();
      Object.defineProperty(bound, "prototype", {
        get: function () { throw new Error("poison"); },
      });
      try { class C extends bound {} return "no-throw"; }
      catch (e) { return e.constructor.name; }
    }`;
    expectVMMatchesNative(src, "f");
  });
});
