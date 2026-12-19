import { describe, expect, it } from "vitest";

import { expectVM, expectVMThrows, native, runVM } from "./helpers.js";

describe("STORE_CONST_LOCAL 指令融合（push-const; store-local → store-const-local）", () => {
  it("基本常量初始化", () => {
    expectVM(`function f(){ let x = 1; return x; }`, "f", 1);
  });

  it("多个常量初始化", () => {
    expectVM(
      `function f(){ let a = 1; let b = 2; let c = 3; return a + b + c; }`,
      "f",
      6,
    );
  });

  it("常量重新赋值", () => {
    expectVM(`function f(){ let x = 1; x = 42; return x; }`, "f", 42);
  });

  it("字符串常量初始化", () => {
    expectVM(`function f(){ let s = "hello"; return s; }`, "f", "hello");
  });

  it("布尔常量初始化", () => {
    expectVM(
      `function f(){ let t = true; let fl = false; return t && fl; }`,
      "f",
      false,
    );
  });

  it("null 常量初始化", () => {
    expectVM(`function f(){ let n = null; return n === null; }`, "f", true);
  });

  it("undefined 常量初始化", () => {
    expectVM(
      `function f(){ let u = undefined; return u === undefined; }`,
      "f",
      true,
    );
  });

  it("const 绑定再赋值抛 TypeError", () => {
    expectVMThrows(
      `function f(){ const x = 1; x = 2; return x; }`,
      "f",
      "TypeError",
    );
  });

  it("常量初始化后立即使用", () => {
    expectVM(`function f(){ let x = 10; let y = x + 5; return y; }`, "f", 15);
  });

  it("常量初始化在循环中", () => {
    expectVM(
      `function f(n){ let s = 0; for(let i = 0; i < n; i++){ s = s + i; } return s; }`,
      "f",
      10,
      [5],
    );
  });

  it("VM 结果与原生执行一致（差分）", () => {
    const src = `function f(){ let a = 1; let b = 2; let c = 3; a = b + c; return a; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});
