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

describe("块级作用域（let / const）", () => {
  it("块内 let 在块外不可见（typeof 为 undefined）", () => {
    const src = `function f() { { let x = 1; } return typeof x; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe("undefined");
  });

  it("块内 let 在块外访问抛 ReferenceError", () => {
    const src = `function f() { { let x = 1; } return x; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("外层 let 在内层块可见", () => {
    const src = `function f() { let x = 1; { x = 2; } return x; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
  });

  it("内层 let 遮蔽外层", () => {
    const src = `function f() { let x = 1; { let x = 2; return x; } }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
  });

  it("相邻块内同名 let 互不影响", () => {
    const src = `function f() { { let x = 1; } { let x = 2; } return 9; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
  });

  it("读取未声明标识符抛 ReferenceError", () => {
    const src = `function f() { return notDefinedAnywhere; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").error).toBe("ReferenceError");
  });

  it("typeof 未声明标识符返回 undefined", () => {
    const src = `function f() { return typeof notDefinedAnywhere; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe("undefined");
  });

  it("typeof 已声明全局返回类型", () => {
    const src = `function f() { return typeof Object; }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
  });

  it("循环体块内 let/const 每轮重新进入 TDZ", () => {
    const sources = [
      // for / while / for-of / for-in / switch：第二次进入同一块时声明尚未初始化。
      `function f() { let t = 1; for (let i = 0; i < 2; i++) { const x = [t ? i : x]; t = 0; } return 1; }`,
      `function f() { let t = 1; let i = 0; while (i++ < 2) { let x = t ? i : x; t = 0; } return 1; }`,
      `function f() { let t = 1; for (const k of [1, 2]) { const x = [t ? k : x]; t = 0; } return 1; }`,
      `function f() { let t = 1; for (const k in { a: 1, b: 2 }) { let x = t ? k : x; t = 0; } return 1; }`,
      `function f() { let t = 1; for (let i = 0; i < 2; i++) { switch (i) { case 0: case 1: let x = t ? i : x; t = 0; } } return 1; }`,
    ];
    for (const src of sources) {
      expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
      expect(outcome(src, "f").error).toBe("ReferenceError");
    }
  });

  it("for-of / for-in / switch 内被捕获的块级声明各自持有本轮绑定", () => {
    const sources = [
      `function f() { const out = []; for (const k of [1, 2, 3]) { let x = k * 10; out.push(() => x); } return out.map((fn) => fn()).join(","); }`,
      `function f() { const out = []; for (const k in { a: 1, b: 2, c: 3 }) { let x = k; out.push(() => x); } return out.map((fn) => fn()).join(","); }`,
      `function f() { const out = []; for (let i = 0; i < 3; i++) { switch (i) { case 0: case 1: case 2: let x = i; out.push(() => x); break; } } return out.map((fn) => fn()).join(","); }`,
      `function f() { const out = []; for (let i = 0; i < 3; i++) { class C { get() { return i; } } out.push(() => new C().get()); } return out.map((fn) => fn()).join(","); }`,
    ];
    for (const src of sources) {
      expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    }
  });
});
