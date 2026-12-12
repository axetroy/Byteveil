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

describe("私有字段的身份按类求值区分（test262 privatefieldget/set-typeerror-4）", () => {
  it("同一类体两次求值的实例互不可见", () => {
    const src = `
      function f() {
        function factory() {
          return class { #x = 1; read(o) { return o.#x; } write(o, v) { o.#x = v; } };
        }
        var C1 = factory(), C2 = factory();
        var a = new C1(), b = new C2();
        var log = [];
        try { a.read(b); log.push("read-ok"); }
        catch (e) { log.push(e instanceof TypeError ? "read-TypeError" : e.name); }
        try { a.write(b, 2); log.push("write-ok"); }
        catch (e) { log.push(e instanceof TypeError ? "write-TypeError" : e.name); }
        log.push(a.read(a), b.read(b));
        return log.join(",");
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe("read-TypeError,write-TypeError,1,1");
  });

  it("两次求值的实例间 `#x in obj` 为 false", () => {
    const src = `
      function f() {
        function factory() { return class { #x = 1; has(o) { return #x in o; } }; }
        var C1 = factory(), C2 = factory();
        var a = new C1(), b = new C2();
        return [a.has(a), a.has(b), a.has({})].join(",");
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe("true,false,false");
  });

  it("同一次求值的实例之间、子类实例访问父类私有字段仍成立", () => {
    const src = `
      function f() {
        function factory() {
          return class { #x = 1; read(o) { return o.#x; } };
        }
        var C = factory();
        class D extends C {}
        var a = new C(), b = new C();
        return [a.read(b), a.read(new D())].join(",");
      }`;
    expect(outcome(src, "f")).toEqual(nativeOutcome(src, "f"));
    expect(outcome(src, "f").value).toBe("1,1");
  });
});
