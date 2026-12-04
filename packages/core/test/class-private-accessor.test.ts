import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f", [5])).toBe(native(src, "f", [5]));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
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
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
