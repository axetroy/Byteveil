import { describe, expect, it } from "vitest";

import {
  expectVM,
  expectVMAsync,
  native,
  runVM,
  runVMAsync,
} from "./helpers.js";

describe("显式资源管理 using / await using", () => {
  it("基本 using 语句", () => {
    const src = `
      function f() {
        let disposed = false;
        using x = {
          [Symbol.dispose]() { disposed = true; }
        };
        return disposed;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("using 变量在作用域结束时自动释放", () => {
    const src = `
      function f() {
        let disposed = false;
        using x = {
          [Symbol.dispose]() { disposed = true; }
        };
        return disposed;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("using 变量在块结束时自动释放", () => {
    const src = `
      function f() {
        let disposed = false;
        {
          using x = {
            [Symbol.dispose]() { disposed = true; }
          }
        }
        return disposed;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("await using 语句", async () => {
    const src = `
      async function f() {
        let disposed = false;
        await using x = {
          [Symbol.asyncDispose]() { disposed = true; return Promise.resolve(); }
        };
        return disposed;
      }`;
    return expect(runVMAsync(src, "f")).resolves.toEqual(
      await native(src, "f"),
    );
  });

  it("using 多个变量", () => {
    const src = `
      function f() {
        let a = false, b = false;
        using x = { [Symbol.dispose]() { a = true; } };
        using y = { [Symbol.dispose]() { b = true; } };
        return [a, b];
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("using 变量可访问外层变量", () => {
    const src = `
      function f() {
        let outer = 42;
        using x = { [Symbol.dispose]() { return outer; } };
        return 42;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("await using 变量", async () => {
    const src = `
      async function f() {
        let disposed = false;
        await using x = {
          [Symbol.asyncDispose]() { disposed = true; return Promise.resolve(); }
        };
        return disposed;
      }`;
    return expect(runVMAsync(src, "f")).resolves.toEqual(
      await native(src, "f"),
    );
  });

  it("await using 在函数中", async () => {
    const src = `
      async function f() {
        let disposed = false;
        await using x = {
          [Symbol.asyncDispose]() { disposed = true; return Promise.resolve(); }
        };
        return disposed;
      }`;
    return expect(runVMAsync(src, "f")).resolves.toEqual(
      await native(src, "f"),
    );
  });

  it("using 变量抛出异常时仍执行释放", () => {
    const src = `
      function f() {
        let disposed = false;
        try {
          using x = { [Symbol.dispose]() { disposed = true; } };
          throw new Error("test");
        } catch(e) {
          return disposed;
        }
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("await using 变量抛出异常时仍执行释放", async () => {
    const src = `
      async function f() {
        let disposed = false;
        try {
          await using x = {
            [Symbol.asyncDispose]() { return Promise.resolve(); }
          };
          throw new Error("test");
        } catch(e) {
          return disposed;
        }
      }`;
    return expect(runVMAsync(src, "f")).resolves.toEqual(
      await native(src, "f"),
    );
  });

  it("using 逆序释放", () => {
    const src = `
      function f() {
        var log = [];
        {
          using a = { [Symbol.dispose]() { log.push("a"); } },
                b = { [Symbol.dispose]() { log.push("b"); } };
        }
        return log;
      }`;
    expectVM(src, "f", ["b", "a"]);
  });

  it("await using 没有 Symbol.asyncDispose 时回退到 Symbol.dispose", async () => {
    const src = `
      async function f() {
        const log = [];
        {
          await using x = {
            [Symbol.dispose]() { log.push("disposed"); }
          };
          log.push("body");
        }
        return log;
      }`;
    await expectVMAsync(src, "f", ["body", "disposed"]);
  });

  it("dispose 方法能访问私有字段与 super", () => {
    const src = `
      function f() {
        var log = [];
        class A { [Symbol.dispose]() { log.push("A"); } }
        class B extends A {
          #x = 7;
          [Symbol.dispose]() { super[Symbol.dispose](); log.push("B" + this.#x); }
        }
        { using r = new B(); }
        return log;
      }`;
    expectVM(src, "f", ["A", "B7"]);
  });
});
