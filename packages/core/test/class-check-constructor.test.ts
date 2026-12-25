/**
 * CHECK_CONSTRUCTOR 编译期消除：
 * - `extends null` 与静态可证为构造器的父类表达式跳过 IsConstructor 运行时探测；
 * - 父类绑定可被改写 / 动态表达式保守保留检查；
 * - 跳过检查后构造、继承与异常语义仍与原生一致。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

/** 编译入口函数，返回反汇编文本中是否仍含 CHECK_CONSTRUCTOR。 */
function emitsCheckConstructor(body: string): boolean {
  const { module } = compile(`function f(){ ${body} }`, {
    functionName: "f",
    sourceType: "script",
  });
  return /^\s*\d+: CHECK_CONSTRUCTOR\b/m.test(disassemble(module));
}

describe("CHECK_CONSTRUCTOR 静态消除判定", () => {
  it("extends null 与静态可证的构造器父类不发射检查", () => {
    const bodies = [
      `class A extends null {} return Object.getPrototypeOf(A.prototype);`,
      `class A {} class B extends A {} return new B() instanceof A;`,
      `const A = class {}; class B extends A {} return new B() instanceof A;`,
      `let A = class {}; class B extends A {} return new B() instanceof A;`,
      `function A() {} class B extends A {} return new B() instanceof A;`,
      `class B extends class {} {} return typeof B;`,
      `class B extends function() {} {} return typeof B;`,
    ];
    for (const body of bodies) {
      expect(emitsCheckConstructor(body), body).toBe(false);
    }
  });

  it("可改写的父类绑定与动态父类表达式保留检查", () => {
    const bodies = [
      `class A {} A = class {}; class B extends A {} return 1;`,
      `class A {} const g = () => { A = class {} }; class B extends A {} return 1;`,
      `let A = class {}; [A] = [class {}]; class B extends A {} return 1;`,
      `let A = class {}; for (A of [class {}]) {} class B extends A {} return 1;`,
      `function getBase() { return class {} } class B extends getBase() {} return 1;`,
      `const ns = { Base: class {} }; class B extends ns.Base {} return 1;`,
      `try { class B extends (() => {}) {} } catch (e) {} return 1;`,
      `try { class B extends async function() {} {} } catch (e) {} return 1;`,
      `try { class B extends function*() {} {} } catch (e) {} return 1;`,
      `let A = class {}; A = null; class B extends A {} return 1;`,
      `var A = class {}; class B extends A {} return 1;`,
    ];
    for (const body of bodies) {
      expect(emitsCheckConstructor(body), body).toBe(true);
    }
  });

  it("var 初始化覆盖函数声明时保守保留检查", () => {
    expect(
      emitsCheckConstructor(
        `function A() {} var A = null; class B extends A {} return 1;`,
      ),
    ).toBe(true);
  });
});

describe("CHECK_CONSTRUCTOR 消除后的语义", () => {
  it("静态可证父类在跳过检查后仍正确继承与构造", () => {
    const bodies = [
      `class A { constructor(x) { this.x = x; } m() { return this.x; } }
       class B extends A { constructor(x) { super(x); } m() { return super.m() + 1; } }
       return new B(4).m();`,
      `const A = class { static s() { return 1; } };
       class B extends A {}
       return B.s();`,
      `function A() {}
       A.prototype.m = function() { return 2; };
       class B extends A {}
       return new B().m();`,
      `let A = class {}; class B extends A {}
       return [new B() instanceof A, Object.getPrototypeOf(B) === A];`,
      `class A extends null {}
       return [Object.getPrototypeOf(A.prototype) === null, Object.getPrototypeOf(A) === Function.prototype];`,
      `class B extends class { static v() { return 5; } } {}
       return B.v();`,
    ];
    for (const body of bodies) {
      expectVMMatchesNative(`function f(){ ${body} }`);
    }
  });

  it("可改写绑定被改成非构造器后抛 TypeError 与原一致", () => {
    const bodies = [
      `class A {} A = 1; class B extends A {} return 1;`,
      `let A = class {}; A = 1; class B extends A {} return 1;`,
      `let A = class {}; [A] = [1]; class B extends A {} return 1;`,
      `let A = class {}; (() => { A = 1; })(); class B extends A {} return 1;`,
      `let A = class {}; for (A of [1]) {} class B extends A {} return 1;`,
      `function A() {} A = 1; class B extends A {} return 1;`,
      `function A() {} var A = 1; class B extends A {} return 1;`,
    ];
    for (const body of bodies) {
      expectVMThrows(`function f(){ ${body} }`, "f", "TypeError");
    }
  });

  it("改写为 null 后按 extends null 处理（保留的检查允许 null）", () => {
    const body = `let A = class {}; A = null; class B extends A {}
      return [Object.getPrototypeOf(B.prototype) === null, Object.getPrototypeOf(B) === Function.prototype];`;
    expectVMMatchesNative(`function f(){ ${body} }`);
  });

  it("非构造器表达式仍抛 TypeError", () => {
    const bodies = [
      `try { class B extends (() => {}) {} return "no-throw"; }
       catch (e) { return e.constructor.name; }`,
      `try { class B extends async function() {} {} return "no-throw"; }
       catch (e) { return e.constructor.name; }`,
      `try { class B extends function*() {} {} return "no-throw"; }
       catch (e) { return e.constructor.name; }`,
    ];
    for (const body of bodies) {
      expectVMMatchesNative(`function f(){ ${body} }`);
    }
  });
});
