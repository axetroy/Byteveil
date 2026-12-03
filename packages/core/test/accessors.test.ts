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

describe("A 类：getter / setter", () => {
  it("对象字面量 getter", () => {
    const src = `function f() { var o = { get x() { return 42; } }; return o.x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("setter 修改闭包状态", () => {
    const src = `function f(v) { var n = 1; var o = { get x() { return n; }, set x(v) { n = v * 2; } }; o.x = v; return o.x; }`;
    expect(runVM(src, "f", [5])).toBe(native(src, "f")(5));
  });

  it("getter 内 this", () => {
    const src = `function f() { var o = { a: 3, get x() { return this.a + 1; } }; return o.x; }`;
    expect(runVM(src, "f")).toBe(native(src, "f")());
  });

  it("计算属性名访问器", () => {
    const src = `function f(k) { var o = { get [k]() { return 7; } }; return o[k]; }`;
    expect(runVM(src, "f", ["z"])).toBe(native(src, "f")("z"));
  });

  it("描述符可枚举可配置", () => {
    const src = `function f() { var o = { get x() { return 1; } }; var d = Object.getOwnPropertyDescriptor(o, "x"); return [d.enumerable, d.configurable]; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f")());
  });

  it("getter 与 setter 合并到同一描述符", () => {
    const src = `function f(v) { var o = { get x() { return 1; }, set x(n) { this._v = n; } }; o.x = v; var d = Object.getOwnPropertyDescriptor(o, "x"); return [typeof d.get, typeof d.set, o._v]; }`;
    expect(runVM(src, "f", [9])).toEqual(native(src, "f")(9));
  });
});
