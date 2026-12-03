import { describe, expect, it } from "vitest";

import { compile, executeFunction } from "@byteveil/core";

function native(source: string, name: string): (...args: unknown[]) => unknown {
  return new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
}

function runVM(source: string, name: string, args: unknown[] = []): unknown {
  const { module } = compile(source, { functionName: name });
  return executeFunction(module, 0, { args });
}

function compare(src: string, name = "f", args: unknown[] = []): void {
  expect(runVM(src, name, args)).toEqual(native(src, name)(...args));
}

describe("TDZ：let/const 初始化前访问", () => {
  it("函数内 let 提前访问抛 ReferenceError", () => {
    const src = [
      "function f() {",
      "  try { return x; } catch (e) { return e instanceof ReferenceError; }",
      "  let x = 1;",
      "}",
    ].join("\n");
    compare(src);
  });

  it("块级 let 提前访问", () => {
    const src = [
      "function f() {",
      "  { try { x; } catch (e) { return e instanceof ReferenceError; } let x = 1; }",
      "  return false;",
      "}",
    ].join("\n");
    compare(src);
  });

  it("闭包在初始化前读取", () => {
    const src = [
      "function f() {",
      "  var g = () => x;",
      "  try { g(); } catch (e) { return e instanceof ReferenceError; }",
      "  let x = 1;",
      "}",
    ].join("\n");
    compare(src);
  });

  it("const 提前访问", () => {
    const src = [
      "function f() {",
      "  try { return y; } catch (e) { return e instanceof ReferenceError; }",
      "  const y = 2;",
      "}",
    ].join("\n");
    compare(src);
  });

  it("初始化后正常读取", () => {
    const src = `function f() { let a = 1; { let b = 2; return a + b; } }`;
    compare(src);
  });
});
