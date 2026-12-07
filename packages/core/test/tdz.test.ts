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

  it("对声明前的 let 赋值也抛 ReferenceError", () => {
    const src = `function f() { x = 1; let x; return x; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("复合赋值 / 自增读取声明前的绑定抛 ReferenceError", () => {
    for (const src of [
      `function f() { x += 1; let x = 0; return x; }`,
      `function f() { x++; let x = 0; return x; }`,
    ]) {
      expect(outcome(src, "f").error).toBe("ReferenceError");
    }
  });

  it("解构赋值写入声明前的绑定抛 ReferenceError", () => {
    const arr = `function f() { [x] = [1]; let x; return x; }`;
    expect(outcome(arr, "f").error).toBe("ReferenceError");
    const obj = `function f() { ({ a: x } = { a: 1 }); let x; return x; }`;
    expect(outcome(obj, "f").error).toBe("ReferenceError");
  });

  it("循环头部的 let 每轮独立绑定，RHS 闭包读到 TDZ", () => {
    const src = `function f() {
      var probe;
      for (let x of [probe = function () { return x; }]) {}
      try { probe(); return "no-throw"; }
      catch (e) { return e.constructor.name; }
    }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe("ReferenceError");
  });
});
