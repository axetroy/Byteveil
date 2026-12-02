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

describe("M4：for...in / for...of", () => {
  it("for...in 遍历键", () => {
    const src = `function f(o) { var s = ""; for (var k in o) { s += k; } return s; }`;
    expect(runVM(src, "f", [{ a: 1, b: 2 }])).toBe(
      native(src, "f")({ a: 1, b: 2 }),
    );
  });

  it("for...of 遍历数组", () => {
    const src = `function f(a) { var s = 0; for (var x of a) { s += x; } return s; }`;
    expect(runVM(src, "f", [[1, 2, 3]])).toBe(native(src, "f")([1, 2, 3]));
  });

  it("for...of 遍历字符串", () => {
    const src = `function f(s) { var r = ""; for (var c of s) { r += c; } return r; }`;
    expect(runVM(src, "f", ["abc"])).toBe(native(src, "f")("abc"));
  });

  it("for...of 中 break", () => {
    const src = `function f(a) { var s = 0; for (var x of a) { if (x > 2) break; s += x; } return s; }`;
    expect(runVM(src, "f", [[1, 2, 3, 4]])).toBe(
      native(src, "f")([1, 2, 3, 4]),
    );
  });

  it("for...in 中 let 变量", () => {
    const src = `function f(o) { let r = 0; for (let k in o) { r += 1; } return r; }`;
    expect(runVM(src, "f", [{ a: 1, b: 2, c: 3 }])).toBe(
      native(src, "f")({ a: 1, b: 2, c: 3 }),
    );
  });
});
