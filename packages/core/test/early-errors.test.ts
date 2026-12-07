import { describe, expect, it } from "vitest";

import { runVM } from "./helpers.js";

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

describe("早错（Early Errors）：编译期/调用期抛 SyntaxError", () => {
  it("let 与 var 同名（函数体顶层）抛 SyntaxError", () => {
    const src = `function f() { let x; var x; return x; }`;
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });

  it("var 与 let 同名（函数体顶层）抛 SyntaxError", () => {
    const src = `function f() { var x; let x; return x; }`;
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });

  it("let 重复声明抛 SyntaxError", () => {
    const src = `function f() { let x; let x; return x; }`;
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });

  it("const 重复声明抛 SyntaxError", () => {
    const src = `function f() { const x = 1; const x = 2; return x; }`;
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });

  it("let 与函数声明同名抛 SyntaxError", () => {
    const src = `function f() { function g() {} let g; return g; }`;
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });

  it("函数声明与 let 同名抛 SyntaxError", () => {
    const src = `function f() { let g; function g() {} return g; }`;
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });

  it("eval 中的 var 与外层 let 同名抛 SyntaxError", () => {
    const src = `function f() { let x; eval('var x;'); return x; }`;
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });

  it("var 与参数同名在非严格模式下不抛错（var 被忽略）", () => {
    const src = `function f(x) { var x; return typeof x; }`;
    const r = outcome(src, "f");
    expect(r.error).toBeUndefined();
    expect(r.value).toBe("undefined");
  });

  it("let 与参数同名抛 SyntaxError", () => {
    const src = `function f(x) { let x; return x; }`;
    expect(outcome(src, "f").error).toBe("SyntaxError");
  });

  it("类表达式的类名与外层 var 不冲突", () => {
    const src = `function f() { var C = 'outside'; var cls = class C {}; return C; }`;
    const r = outcome(src, "f");
    expect(r.error).toBeUndefined();
    expect(r.value).toBe("outside");
  });

  it("嵌套块内的 let 与外层 var 不冲突", () => {
    const src = `function f() { var x; { let x; } return x; }`;
    const r = outcome(src, "f");
    expect(r.error).toBeUndefined();
    expect(r.value).toBeUndefined();
  });
});
