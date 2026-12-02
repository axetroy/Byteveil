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

function clear(name: string): void {
  delete (globalThis as Record<string, unknown>)[name];
}

describe("A 类：隐式全局赋值", () => {
  it("简单赋值与读取", () => {
    clear("bvImplicitA");
    const src = `function f() { bvImplicitA = 5; return bvImplicitA; }`;
    const expected = native(src, "f")();
    clear("bvImplicitA");
    expect(runVM(src, "f")).toBe(expected);
  });

  it("复合赋值", () => {
    clear("bvImplicitB");
    const src = `function f() { bvImplicitB = 1; bvImplicitB += 4; bvImplicitB *= 2; return bvImplicitB; }`;
    const expected = native(src, "f")();
    clear("bvImplicitB");
    expect(runVM(src, "f")).toBe(expected);
  });

  it("前缀 / 后缀 ++", () => {
    clear("bvImplicitC");
    const src = `function f() { bvImplicitC = 1; var a = bvImplicitC++; var b = ++bvImplicitC; return [a, b, bvImplicitC]; }`;
    const expected = native(src, "f")();
    clear("bvImplicitC");
    expect(runVM(src, "f")).toEqual(expected);
  });

  it("逻辑赋值", () => {
    clear("bvImplicitD");
    const src = `function f() { bvImplicitD = 0; bvImplicitD ||= 7; bvImplicitD &&= 8; return bvImplicitD; }`;
    const expected = native(src, "f")();
    clear("bvImplicitD");
    expect(runVM(src, "f")).toBe(expected);
  });
});
