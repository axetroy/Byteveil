import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

// 运行并归一化结果：正常返回 { value }，抛错返回 { error: 构造器名 }。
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

describe("let / const / class TDZ（提前访问抛 ReferenceError）", () => {
  it("let 声明前访问", () => {
    const src = `function f() { return x; let x = 1; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("const 声明前访问", () => {
    const src = `function f() { return x; const x = 1; }`;
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("class 声明前访问", () => {
    const src = `function f() { return C; class C {} }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("闭包在声明前调用触发 TDZ", () => {
    const src = `function f() { var g = () => C; var r = g(); class C {} return r; }`;
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("typeof 声明前访问也触发 TDZ", () => {
    const src = `function f() { return typeof x; let x = 1; }`;
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("块内 let 声明前访问", () => {
    const src = `function f() { { return x; let x = 1; } }`;
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("声明后访问正常", () => {
    const src = `function f() { let x = 1; const y = 2; class C {} return [x, y, typeof C]; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
  });
});
