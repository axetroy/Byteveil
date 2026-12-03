import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("两个类各自 #v 互不干扰", () => {
    const src = `
      function f() {
        class A { #v = 1; g() { return this.#v; } }
        class B { #v = 9; g() { return this.#v; } }
        return [new A().g(), new B().g()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("品牌检查：非类实例访问私有字段抛 TypeError（顶层 catch）", () => {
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
