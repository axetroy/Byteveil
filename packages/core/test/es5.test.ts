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

describe("M4/ES5：位运算 / instanceof / in / 逗号 / delete / do-while", () => {
  it("位运算 & | ^", () => {
    const src = `function f(a, b) { return (a & b) | (a ^ b); }`;
    for (const [a, b] of [
      [6, 3],
      [0, 255],
      [-1, 7],
    ]) {
      expect(runVM(src, "f", [a, b])).toBe(native(src, "f")(a, b));
    }
  });

  it("移位 << >> >>>", () => {
    const src = `function f(a, b) { return (a << b) >>> 1; }`;
    expect(runVM(src, "f", [3, 2])).toBe(native(src, "f")(3, 2));
  });

  it("按位取反 ~", () => {
    const src = `function f(a) { return ~a; }`;
    expect(runVM(src, "f", [5])).toBe(native(src, "f")(5));
  });

  it("instanceof", () => {
    const src = `function f(o) { return o instanceof Object; }`;
    expect(runVM(src, "f", [{ x: 1 }])).toBe(native(src, "f")({ x: 1 }));
  });

  it("in", () => {
    const src = `function f(o) { return "x" in o; }`;
    expect(runVM(src, "f", [{ x: 1 }])).toBe(native(src, "f")({ x: 1 }));
  });

  it("逗号运算符", () => {
    const src = `function f(a) { return (a, a + 1); }`;
    expect(runVM(src, "f", [41])).toBe(native(src, "f")(41));
  });

  it("delete", () => {
    const src = `function f(o) { delete o.x; return o.x; }`;
    expect(runVM(src, "f", [{ x: 1 }])).toBe(native(src, "f")({ x: 1 }));
  });

  it("do...while", () => {
    const src = `function f(n) { var s = 0; do { s += n; n--; } while (n > 0); return s; }`;
    for (const n of [0, 3, 5]) {
      expect(runVM(src, "f", [n])).toBe(native(src, "f")(n));
    }
  });

  it("debugger 语句为空操作", () => {
    const src = `function f() { debugger; return 1; }`;
    expect(runVM(src, "f")).toBe(1);
  });
});
