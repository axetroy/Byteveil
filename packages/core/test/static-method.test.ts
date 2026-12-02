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

describe("A 类：静态方法", () => {
  it("调用静态方法", () => {
    const src = `function f() { class C { static m(a) { return a * 2; } } return C.m(3); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("静态方法内 this 为类", () => {
    const src = `function f() { class C { static get() { return this === C; } } return C.get(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("静态与实例方法并存", () => {
    const src = `function f() { class C { static s() { return 1; } m() { return 2; } } var c = new C(); return C.s() + c.m(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("静态方法调用另一个静态方法", () => {
    const src = `function f() { class C { static a() { return 5; } static b() { return C.a() + 1; } } return C.b(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });
});
