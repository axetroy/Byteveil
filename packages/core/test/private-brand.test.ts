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

describe("私有方法/访问器品牌检查", () => {
  it("私有方法在非实例上抛 TypeError", () => {
    const src = `
      function f() {
        class C { #m() { return 1; } read(o) { return o.#m(); } }
        try { new C().read({}); return "no"; } catch (e) { return e instanceof TypeError; }
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe(true);
  });

  it("私有访问器在非实例上抛 TypeError", () => {
    const src = `
      function f() {
        class C { get #x() { return 1; } read(o) { return o.#x; } }
        try { new C().read({}); return "no"; } catch (e) { return e instanceof TypeError; }
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe(true);
  });

  it("私有方法在实例上正常", () => {
    const src = `
      function f() {
        class C { #m() { return 1; } read(o) { return o.#m(); } }
        return new C().read(new C());
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
  });

  it("子类实例可访问父类私有方法（继承）", () => {
    const src = `
      function f() {
        class A { #m() { return 1; } read(o) { return o.#m(); } }
        class B extends A {}
        return new A().read(new B());
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
  });

  it("静态私有方法在非类上抛 TypeError", () => {
    const src = `
      function f() {
        class C { static #m() { return 1; } static read(o) { return o.#m(); } }
        try { C.read({}); return "no"; } catch (e) { return e instanceof TypeError; }
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe(true);
  });

  it("静态私有方法在类上正常", () => {
    const src = `
      function f() {
        class C { static #m() { return 1; } static read(o) { return o.#m(); } }
        return C.read(C);
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
  });
});
