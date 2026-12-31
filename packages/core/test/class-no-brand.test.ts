/**
 * 无品牌类（noBrand）：类子树内无私有名 / super / 动态计算键时，编译期跳过
 * INIT_BRAND / SET_HANDLE_BRAND，运行时跳过品牌与类作用域登记。
 *
 * 这里校验：
 * - 无私有名的类确实不发射品牌指令并使用 NO_BRAND 构造变体；
 * - 含私有名 / super / 动态计算键 / `__bvP*` 键的类保守保留品牌路径；
 * - 跳过品牌后构造、继承、字段、访问器、嵌套类等行为与原生一致。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

function collectOpcodes(body: string): Set<string> {
  const { module } = compile(`function f(){ ${body} }`, {
    functionName: "f",
    sourceType: "script",
  });
  const text = disassemble(module);
  const ops = new Set<string>();
  for (const match of text.matchAll(/^\s*\d+: ([A-Z][A-Z0-9_]*)/gm)) {
    ops.add(match[1]!);
  }
  return ops;
}

describe("无品牌类判定与字节码", () => {
  it("无私有名 / super / 动态键的类跳过品牌指令", () => {
    const ops = collectOpcodes(`
      class A {
        constructor(x) { this.x = x; }
        m() { return this.x; }
        get v() { return this.x + 1; }
        set v(n) { this.x = n; }
        static s() { return 2; }
      }
      class B extends A {}
      const b = new B(1);
      return b.m() + A.s();
    `);
    expect(
      ops.has("MAKE_CLASS_NO_BRAND") || ops.has("MAKE_DERIVED_CLASS_NO_BRAND"),
    ).toBe(true);
    expect(ops.has("MAKE_CLASS_NO_BRAND")).toBe(true);
    expect(ops.has("MAKE_DERIVED_CLASS_NO_BRAND")).toBe(true);
    expect(ops.has("INIT_BRAND")).toBe(false);
    expect(ops.has("SET_HANDLE_BRAND")).toBe(false);
  });

  it("含私有字段 / 私有方法 / 私有访问器的类保留品牌", () => {
    for (const body of [
      `class C { #x = 1; m(){ return this.#x } } return new C().m();`,
      `class C { #m(){ return 1 } m(){ return this.#m() } } return new C().m();`,
      `class C { #x = 1; get v(){ return this.#x } } return new C().v;`,
    ]) {
      const ops = collectOpcodes(body);
      expect(ops.has("SET_HANDLE_BRAND")).toBe(true);
      expect(ops.has("MAKE_CLASS")).toBe(true);
      expect(ops.has("MAKE_CLASS_NO_BRAND")).toBe(false);
    }
  });

  it("含 super 的类保留品牌（静态 super 需要动态刷新基对象）", () => {
    const ops = collectOpcodes(`
      class A { m(){ return 1 } }
      class B extends A {
        m() { return super.m() + 1 }
        static s() { return super.toString() !== ""; }
      }
      return new B().m();
    `);
    expect(ops.has("MAKE_CLASS_NO_BRAND")).toBe(true); // A 仍可无品牌
    expect(ops.has("MAKE_DERIVED_CLASS")).toBe(true); // B 因 super 保留品牌
    expect(ops.has("MAKE_DERIVED_CLASS_NO_BRAND")).toBe(false);
    expect(ops.has("SET_HANDLE_BRAND")).toBe(true);
  });

  it("仅 super() 构造调用的派生类可跳过品牌且语义一致", () => {
    const body = `
      class A { constructor(x) { this.x = x; } area() { return this.x * this.x; } }
      class B extends A { constructor(x) { super(x); this.y = x + 1; } m() { return this.x + this.y; } }
      const b = new B(3);
      return [b.x, b.y, b.m(), Object.getPrototypeOf(B) === A];
    `;
    const ops = collectOpcodes(body);
    expect(ops.has("MAKE_DERIVED_CLASS_NO_BRAND")).toBe(true);
    expect(ops.has("MAKE_DERIVED_CLASS")).toBe(false);
    expect(ops.has("SET_HANDLE_BRAND")).toBe(false);
    expectVMMatchesNative(`function f(){ ${body} }`, "f", []);
  });

  it("动态计算属性访问 / 计算成员名 / __bvP 键保留品牌", () => {
    for (const body of [
      `class C { m(o, k) { return o[k]; } } return new C().m({ a: 1 }, "a");`,
      `class C { m(o) { return o["__bvP0"]; } } return new C().m({});`,
      `class C { m(o) { return o.__bvP0; } } return new C().m({});`,
      `function g(k) { class C { [k]() { return 1; } } return new C()[k](); } return g("a");`,
      `class C { [x()]() { return 1; } } function x(){ return "a"; } return new C().a();`,
    ]) {
      const ops = collectOpcodes(body);
      expect(ops.has("SET_HANDLE_BRAND")).toBe(true);
      expect(ops.has("MAKE_CLASS")).toBe(true);
      expect(ops.has("MAKE_CLASS_NO_BRAND")).toBe(false);
    }
  });
});

describe("无品牌类差分语义", () => {
  it("构造、方法、访问器、静态成员与字面量计算键", () => {
    expectVMMatchesNative(`function f(){
      class C {
        count = 0;
        constructor(v) { this.count = v; }
        add(k) { this.count += k; return this.count; }
        get value() { return this.count; }
        set value(v) { this.count = v * 2; }
        static make(v) { return new C(v); }
        ["lit"]() { return 7; }
      }
      const c = C.make(3);
      c.value = 5;
      return [c.add(1), c.value, c.lit(), c.count];
    }`);
  });

  it("无私有名派生类继承带私有字段的父类", () => {
    expectVMMatchesNative(`function f(){
      class Base {
        #secret = 40;
        getSecret() { return this.#secret; }
      }
      class Sub extends Base {
        y = 2;
      }
      const s = new Sub();
      return [s.getSecret(), s.y, s instanceof Base];
    }`);
  });

  it("无品牌父类被带私有字段的子类继承", () => {
    expectVMMatchesNative(`function f(){
      class Base {
        x = 1;
        getX() { return this.x; }
      }
      class Sub extends Base {
        #y = 2;
        total() { return this.getX() + this.#y; }
      }
      return new Sub().total();
    }`);
  });

  it("无品牌类可作为带品牌类的父类（super 构造与字段）", () => {
    expectVMMatchesNative(`function f(){
      class Base {
        constructor(x) { this.x = x; }
        m() { return this.x; }
        static s = 10;
      }
      class Sub extends Base {
        #extra = 5;
        constructor(x) { super(x + 1); }
        total() { return this.m() + this.#extra; }
        static t() { return Base.s + 1; }
      }
      const s = new Sub(2);
      return [s.total(), Sub.t(), Object.getPrototypeOf(Sub) === Base];
    }`);
  });

  it("不可扩展实例与 Reflect.construct", () => {
    expectVMMatchesNative(`function f(){
      class C {
        constructor() { Object.preventExtensions(this); }
        m() { return 1; }
      }
      const a = new C();
      const b = Reflect.construct(C, []);
      return [Object.isExtensible(a), a.m(), Object.isExtensible(b), b.m()];
    }`);
  });

  it("嵌套类：带品牌外层中的无品牌内层 / 无品牌外层中的带私有内层", () => {
    expectVMMatchesNative(`function f(){
      class Outer {
        #x = 1;
        make() {
          class Inner {
            val() { return 2; }
          }
          return new Inner().val() + this.#x;
        }
      }
      class Plain {
        make() {
          class Inner {
            #y = 3;
            val() { return this.#y; }
          }
          return new Inner().val();
        }
      }
      return [new Outer().make(), new Plain().make()];
    }`);
  });

  it("静态 super 在修改原型后仍动态生效（保留品牌路径）", () => {
    expectVMMatchesNative(`function f(){
      class A { static m() { return 1; } }
      class B extends A { static m() { return super.m() + 1; } }
      Object.setPrototypeOf(B, class { static m() { return 10; } });
      return B.m();
    }`);
  });
});
