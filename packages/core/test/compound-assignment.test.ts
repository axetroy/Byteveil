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

describe("A 类：复合赋值 / 逻辑赋值", () => {
  it("位运算复合赋值", () => {
    const src = `function f(a, b) { a &= b; a |= b; a ^= b; a <<= 1; a >>= 1; a >>>= 1; return a; }`;
    for (const [a, b] of [
      [6, 3],
      [-1, 7],
      [0, 15],
    ]) {
      expect(runVM(src, "f", [a, b])).toBe(native(src, "f")(a, b));
    }
  });

  it("成员表达式复合赋值", () => {
    const src = `function f(o) { o.x += 2; o.x *= 3; return o.x; }`;
    expect(runVM(src, "f", [{ x: 1 }])).toBe(native(src, "f")({ x: 1 }));
  });

  it("成员位运算复合赋值", () => {
    const src = `function f(o) { o.x |= 8; o.x &= 10; return o.x; }`;
    expect(runVM(src, "f", [{ x: 3 }])).toBe(native(src, "f")({ x: 3 }));
  });

  it("&&= 短路", () => {
    const src = `function f(a, b) { a &&= b; return a; }`;
    expect(runVM(src, "f", [0, 5])).toBe(native(src, "f")(0, 5));
    expect(runVM(src, "f", [3, 5])).toBe(native(src, "f")(3, 5));
  });

  it("||= 短路", () => {
    const src = `function f(a, b) { a ||= b; return a; }`;
    expect(runVM(src, "f", [3, 5])).toBe(native(src, "f")(3, 5));
    expect(runVM(src, "f", [0, 5])).toBe(native(src, "f")(0, 5));
  });

  it("??= 仅 null/undefined 赋值", () => {
    const src = `function f(a, b) { a ??= b; return a; }`;
    expect(runVM(src, "f", [null, 5])).toBe(native(src, "f")(null, 5));
    expect(runVM(src, "f", [0, 5])).toBe(native(src, "f")(0, 5));
  });

  it("成员逻辑赋值只求值目标一次", () => {
    const src = `function f(o) { var n = 0; o.x ||= (n++, 7); return [o.x, n]; }`;
    expect(runVM(src, "f", [{ x: 0 }])).toEqual(native(src, "f")({ x: 0 }));
  });
});
