import { describe, expect, it } from "vitest";

import { compile, executeFunction } from "@byteveil/core";

function native(
  source: string,
  name: string,
  args: unknown[] = [],
  thisValue?: unknown,
  _globalObject?: object,
): unknown {
  const fn = new Function(`${source}\nreturn ${name};`)() as (
    this: unknown,
    ...a: unknown[]
  ) => unknown;
  return fn.apply(thisValue, args);
}

function runVM(source: string, name: string, args: unknown[] = []): unknown {
  const { module } = compile(source, { functionName: name });
  return executeFunction(module, 0, { args });
}

describe("M4：类与构造调用", () => {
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("无构造函数", () => {
    const src = `
      function f() {
        class C {}
        var c = new C();
        return typeof c;
      }`;
    expect(runVM(src, "f")).toBe("object");
  });

  it("构造函数默认 / rest 参数", () => {
    const src = `
      function f() {
        class C {
          constructor(a, b = 10, ...rest) { this.sum = a + b + rest.length; }
        }
        return new C(1, 2, 3, 4).sum;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("支持静态方法", () => {
    expect(() =>
      compile(`function f(){ class C { static m() {} } }`),
    ).not.toThrow();
  });
});

describe("M4：继承 extends / super", () => {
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("继承链 instanceof", () => {
    const src = `
      function f() {
        class A {}
        class B extends A {}
        var b = new B();
        return (b instanceof A) && (b instanceof B);
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
