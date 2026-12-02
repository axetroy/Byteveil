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

describe("M4：正则字面量", () => {
  it("test 方法", () => {
    const src = `function f() { return /ab+c/i.test("ABBC"); }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("作为宿主方法参数（replace）", () => {
    const src = `function f(s) { return s.replace(/o/g, "0"); }`;
    expect(runVM(src, "f", ["foo"])).toBe(native(src, "f")("foo"));
  });

  it("source 与 flags", () => {
    const src = `function f() { return /x/.source + "/" + /a/gi.flags; }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("exec 捕获组", () => {
    const src = `function f(s) { return /(\\d+)/.exec(s)[1]; }`;
    expect(runVM(src, "f", ["ab123cd"])).toBe(native(src, "f")("ab123cd"));
  });

  it("typeof 正则", () => {
    const src = `function f() { return typeof /x/; }`;
    expect(runVM(src, "f")).toBe("object");
  });
});
