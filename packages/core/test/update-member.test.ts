import { describe, expect, it } from "vitest";

import { compile, executeFunction } from "@byteveil/core";

function native(source: string, name: string): (...args: unknown[]) => unknown {
  return new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
}

function runVM(source: string, name: string, args: unknown[] = []): unknown {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return executeFunction(module, 0, { args });
}

describe("A 类：++/-- 非标识符目标", () => {
  it("成员后缀 ++", () => {
    const src = `function f(o) { var r = o.x++; return [r, o.x]; }`;
    expect(runVM(src, "f", [{ x: 1 }])).toEqual(native(src, "f")({ x: 1 }));
  });

  it("成员前缀 ++", () => {
    const src = `function f(o) { var r = ++o.x; return [r, o.x]; }`;
    expect(runVM(src, "f", [{ x: 1 }])).toEqual(native(src, "f")({ x: 1 }));
  });

  it("计算属性后缀 --", () => {
    const src = `function f(a) { var r = a[0]--; return [r, a[0]]; }`;
    expect(runVM(src, "f", [[5]])).toEqual(native(src, "f")([5]));
  });

  it("arguments 元素 ++", () => {
    const src = `function f() { arguments[0] = 7; arguments[0]++; return arguments[0]; }`;
    expect(runVM(src, "f", [0])).toBe(native(src, "f")(0));
  });
});
