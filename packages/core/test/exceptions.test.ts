import { afterEach, describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

afterEach(() => {
  delete (globalThis as { __finally?: unknown }).__finally;
});

describe("try / catch / finally", () => {
  it("catch 捕获抛出的值", () => {
    const src = `function f() { try { throw "x"; } catch (e) { return e; } }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("捕获宿主函数抛出的异常", () => {
    const src = `
      function f() {
        try { JSON.parse("{bad"); } catch (e) { return "caught"; }
        return "no";
      }`;
    expect(runVM(src, "f")).toBe("caught");
  });

  it("finally 在正常完成时执行", () => {
    const src = `
      function f() {
        var log = "";
        try { log += "t"; } finally { log += "f"; }
        return log;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("catch + finally 顺序正确", () => {
    const src = `
      function f() {
        var log = "";
        try { throw 1; } catch (e) { log += "c"; } finally { log += "f"; }
        return log;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("未捕获异常在 finally 之后继续抛出", () => {
    const src = `
      function f() {
        try { throw "e"; } finally { globalThis.__finally = (globalThis.__finally || 0) + 1; }
      }`;
    expect(() => runVM(src, "f")).toThrow("e");
    expect((globalThis as { __finally?: number }).__finally).toBe(1);
  });

  it("嵌套 try", () => {
    const src = `
      function f() {
        try {
          try { throw "inner"; } catch (e) { throw e + "!"; }
        } catch (e2) { return e2; }
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("try 之外的 return 不受影响", () => {
    const src = `
      function f() {
        try { var x = 1; } catch (e) {}
        return 5;
      }`;
    expect(runVM(src, "f")).toBe(5);
  });

  it("嵌套函数内的 try / catch 正常捕获（异常表使用绝对偏移）", () => {
    const src = `
      function f() {
        var g = function () {
          try { throw 1; } catch (e) { return e + 1; }
        };
        return g();
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("catch 形参支持数组解构", () => {
    const src = `
      function f() {
        try { throw [1, 2]; } catch ([a, b]) { return a + b; }
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("catch 形参支持对象解构", () => {
    const src = `
      function f() {
        try { throw { message: "boom", code: 7 }; } catch ({ code }) { return code; }
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("catch 形参解构失败时向外传播", () => {
    const src = `
      function f() {
        try {
          try { throw null; } catch ({}) {}
        } catch (e) { return e instanceof TypeError; }
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
