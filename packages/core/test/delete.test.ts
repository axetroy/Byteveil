import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

function outcome(
  source: string,
  name: string,
  args: unknown[] = [],
): { value?: unknown; error?: string } {
  try {
    return { value: runVM(source, name, args) };
  } catch (e) {
    return { error: (e as { constructor: { name: string } }).constructor.name };
  }
}
function nativeOutcome(
  source: string,
  name: string,
  args: unknown[] = [],
): { value?: unknown; error?: string } {
  try {
    return { value: native(source, name, args) };
  } catch (e) {
    return { error: (e as { constructor: { name: string } }).constructor.name };
  }
}

describe("delete 运算", () => {
  it("delete obj.x 成员", () => {
    const src = `function f() { var o = { x: 1 }; return delete o.x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("delete obj[k] 计算成员", () => {
    const src = `function f() { var o = { x: 1 }; return delete o["x"]; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("delete 标识符（sloppy）返回 false", () => {
    const src = `function f() { var x = 1; return delete x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
    expect(runVM(src, "f")).toBe(false);
  });

  it("delete 非引用表达式返回 true", () => {
    const src = `function f() { return delete (1 + 2); }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("delete 标识符参与运算", () => {
    const src = `function f() { var x = 1; return delete x + 1; }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("严格模式 delete 标识符为 SyntaxError", () => {
    const src = `function f() { "use strict"; var x = 1; return delete x; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });
});
