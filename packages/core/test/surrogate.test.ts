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

describe("字符串常量：UTF-16 码元往返", () => {
  it("孤立代理项可精确往返", () => {
    const src = `function f() { return "\\ud834\\udf06".substr(1); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("孤立高位代理项", () => {
    const src = `function f() { return "\\ud834x".charCodeAt(0); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("emoji（代理对）保持完整", () => {
    const src = `function f() { return "a\\ud83d\\ude00b".length; }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("包含 NUL 与高位字符", () => {
    const src = `function f() { return "\\u0000\\uffff".length; }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });
});
