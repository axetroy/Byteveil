import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("计算类字段名 / 方法名 [k]", () => {
  it("计算实例字段名", () => {
    const src = `
      function f() {
        var k = "a";
        class C { [k] = 1; get() { return this.a; } }
        return new C().get();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("计算静态字段名", () => {
    const src = `
      function f() {
        var k = "s";
        class C { static [k] = 5; static get() { return C.s; } }
        return C.get();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("计算方法名", () => {
    const src = `
      function f() {
        var k = "m";
        class C { [k]() { return 7; } }
        return new C().m();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("计算静态方法名", () => {
    const src = `
      function f() {
        var k = "sm";
        class C { static [k]() { return 8; } }
        return C.sm();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("计算访问器名", () => {
    const src = `
      function f() {
        var k = "x";
        class C { get [k]() { return 9; } }
        return new C().x;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("计算成员名按声明序求值", () => {
    const src = `
      function f() {
        var i = 0;
        class C { [i++] = 10; [i++] = 20; sum() { return this[0] + this[1]; } }
        return [i, new C().sum()];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("计算 key 引用外层变量（构造器捕获）", () => {
    const src = `
      function f() {
        var base = "key";
        class C { [base] = 3; get() { return this.key; } }
        return new C().get();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("计算 key 与静态块按序交互", () => {
    const src = `
      function f() {
        var n = 0;
        class C {
          static [n++] = "a";
          static { C.c = n; }
        }
        return [C.a, C.c];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});
