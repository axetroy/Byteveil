import { afterEach, describe, expect, it } from "vitest";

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

afterEach(() => {
  delete (globalThis as { __a?: unknown }).__a;
  delete (globalThis as { __b?: unknown }).__b;
});

describe("M4：try/catch 内 return（含 finally）", () => {
  it("try 内 return 会执行 finally", () => {
    const src = `
      function f() {
        try { return "t"; } finally { globalThis.__a = (globalThis.__a || 0) + 1; }
      }`;
    const expected = native(src, "f")();
    delete (globalThis as { __a?: unknown }).__a; // 重置原生执行的副作用
    expect(runVM(src, "f")).toBe(expected);
    expect((globalThis as { __a?: number }).__a).toBe(1);
  });

  it("catch 内 return 会执行 finally", () => {
    const src = `
      function f() {
        try { throw "e"; } catch (e) { return "c"; } finally { globalThis.__a = (globalThis.__a || 0) + 1; }
      }`;
    expect(runVM(src, "f")).toBe("c");
    expect((globalThis as { __a?: number }).__a).toBe(1);
  });

  it("嵌套 finally 按内→外执行", () => {
    const src = `
      function f() {
        try {
          try { return 1; } finally { globalThis.__a = (globalThis.__a || 0) + 1; }
        } finally { globalThis.__b = (globalThis.__b || 0) + 1; }
      }`;
    expect(runVM(src, "f")).toBe(1);
    expect((globalThis as { __a?: number }).__a).toBe(1);
    expect((globalThis as { __b?: number }).__b).toBe(1);
  });

  it("finally 内 return 暂不支持", () => {
    expect(() =>
      compile(`function f(){ try {} finally { return 1; } }`),
    ).toThrow(/return inside finally is not supported/);
  });

  it("finally 内 throw 允许", () => {
    expect(() =>
      runVM(`function f(){ try {} finally { throw "x"; } }`, "f"),
    ).toThrow("x");
  });
});
