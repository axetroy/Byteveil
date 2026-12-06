import { describe, it } from "vitest";

import { expectVM, expectVMThrows } from "./helpers.js";

describe("私有访问器 get/set #x", () => {
  it("实例私有 getter", () => {
    const src = `
      function f() {
        class C {
          #v = 42;
          get #x() { return this.#v; }
          read() { return this.#x; }
        }
        return new C().read();
      }`;
    expectVM(src, "f", 42);
  });

  it("实例私有 setter 修改状态", () => {
    const src = `
      function f(v) {
        class C {
          #v = 1;
          get #x() { return this.#v; }
          set #x(n) { this.#v = n * 2; }
          set(v) { this.#x = v; }
          get() { return this.#x; }
        }
        var c = new C();
        c.set(v);
        return c.get();
      }`;
    expectVM(src, "f", 10, [5]);
  });

  it("私有 getter 内 this 绑定接收者", () => {
    const src = `
      function f() {
        class C {
          #a = 3;
          get #x() { return this.#a + 1; }
          read() { return this.#x; }
        }
        return new C().read();
      }`;
    expectVM(src, "f", 4);
  });

  it("私有访问器复合赋值", () => {
    const src = `
      function f() {
        class C {
          #v = 10;
          get #x() { return this.#v; }
          set #x(n) { this.#v = n; }
          add(n) { this.#x += n; return this.#x; }
        }
        return new C().add(5);
      }`;
    expectVM(src, "f", 15);
  });

  it("静态私有访问器", () => {
    const src = `
      function f() {
        class C {
          static #v = 7;
          static get #x() { return this.#v; }
          static set #x(n) { this.#v = n; }
          static set(n) { C.#x = n; }
          static get() { return C.#x; }
        }
        C.set(9);
        return C.get();
      }`;
    expectVM(src, "f", 9);
  });

  it("仅 getter 的私有访问器可读", () => {
    const src = `
      function f() {
        class C {
          #v = 1;
          get #x() { return this.#v; }
          read() { return this.#x; }
        }
        return new C().read();
      }`;
    expectVM(src, "f", 1);
  });

  it("只读私有访问器复合赋值抛 TypeError", () => {
    // 只读私有访问器不可写：PutValue 抛 TypeError（读取与 RHS 求值均已发生）。
    const src = `
      function f() {
        class C {
          get #field() { return 1; }
          compoundAssignment() { return this.#field += 1; }
        }
        return new C().compoundAssignment();
      }`;
    expectVMThrows(src, "f", "TypeError");
  });
});
