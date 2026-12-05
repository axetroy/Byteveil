import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("私有成员 #x（字段 / 方法 / 静态）", () => {
  it("私有实例字段读写", () => {
    const src = `
      function f() {
        class C {
          #x = 1;
          get() { return this.#x; }
          add(v) { this.#x += v; }
        }
        var c = new C();
        c.add(4);
        return c.get();
      }`;
    expectVM(src, "f", 5);
  });

  it("私有方法", () => {
    const src = `
      function f() {
        class C {
          #x = 5;
          #d() { return this.#x * 2; }
          get() { return this.#d(); }
        }
        return new C().get();
      }`;
    expectVM(src, "f", 10);
  });

  it("私有字段捕获外层变量", () => {
    const src = `
      function f() {
        var base = 10;
        class C {
          #x = base + 1;
          get() { return this.#x; }
        }
        return new C().get();
      }`;
    expectVM(src, "f", 11);
  });

  it("多个私有字段 + 写入", () => {
    const src = `
      function f() {
        class C {
          #a = 1;
          #b = 2;
          sum() { return this.#a + this.#b; }
          setB(v) { this.#b = v; }
        }
        var c = new C();
        c.setB(10);
        return c.sum();
      }`;
    expectVM(src, "f", 11);
  });

  it("私有静态字段", () => {
    const src = `
      function f() {
        class C {
          static #s = 1;
          static bump() { C.#s += 1; return C.#s; }
        }
        C.bump();
        return C.bump();
      }`;
    expectVM(src, "f", 3);
  });

  it("派生类继承父类私有字段", () => {
    const src = `
      function f() {
        class A {
          #x = 1;
          get() { return this.#x; }
        }
        class B extends A {}
        return new B().get();
      }`;
    expectVM(src, "f", 1);
  });

  it("两个类各自 #v 互不干扰", () => {
    const src = `
      function f() {
        class A { #v = 1; g() { return this.#v; } }
        class B { #v = 9; g() { return this.#v; } }
        return [new A().g(), new B().g()];
      }`;
    expectVM(src, "f", [1, 9]);
  });

  it("品牌检查：非类实例访问私有字段抛 TypeError", () => {
    const src = `
      function f() {
        class C {
          #x = 1;
          read(o) { return o.#x; }
        }
        var c = new C();
        try {
          c.read({});
          return "no-throw";
        } catch (e) {
          return e instanceof TypeError ? "threw-type" : "threw-other";
        }
      }`;
    expectVM(src, "f", "threw-type");
  });
});
