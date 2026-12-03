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

describe("类静态字段", () => {
  it("基本静态字段", () => {
    const src = `function f() { class C { static x = 1; } return C.x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("静态字段表达式求值", () => {
    const src = `function f(a) { class C { static x = a * 2 + 1; } return C.x; }`;
    expect(runVM(src, "f", [3])).toBe(native(src, "f")(3));
  });

  it("静态字段引用类名", () => {
    const src = `function f() { class C { static v = 5; static w = C.v + 1; } return C.w; }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("静态字段与静态方法共存", () => {
    const src = `function f() { class C { static x = 2; static m() { return this.x * 3; } } return C.m(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("无初始化器 → undefined", () => {
    const src = `function f() { class C { static x; } return C.x === undefined; }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("静态字段为函数", () => {
    const src = `function f() { class C { static m = function () { return 9; }; } return C.m(); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });
});
