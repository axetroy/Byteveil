/**
 * 私有成员可见性深度编码：
 * - 编译器把访问点词法类链到声明类的深度编进私有指令操作数；
 * - 运行时按深度直达目标作用域比较，同形私有名 / 多次类求值不串味；
 * - 常量池 `__bvP*` 私有键静态分类与动态键行为保持一致。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";

import { expectVMMatchesNative, expectVMThrows, runVM } from "./helpers.js";

function privateOps(body: string): string[] {
  const { module } = compile(`function f(){ ${body} }`, {
    functionName: "f",
    sourceType: "script",
  });
  return disassemble(module)
    .split("\n")
    .filter((line) =>
      /\b(GET_PRIVATE|SET_PRIVATE|INIT_PRIVATE|HAS_PRIVATE)\b/.test(line),
    )
    .map((line) => line.trim());
}

describe("私有成员指令的深度操作数", () => {
  it("本类私有字段访问编码深度 0", () => {
    const ops = privateOps(
      `class A { #x = 1; m() { return this.#x; } } return new A().m();`,
    );
    expect(ops.length).toBeGreaterThan(0);
    for (const line of ops) {
      expect(line).toMatch(/\b[0-9]+ 0$/);
    }
  });

  it("嵌套类访问外层类私有字段编码深度 1", () => {
    const ops = privateOps(
      `class A { #x = 1; m() { class B { n(o) { return o.#x; } } return new B().n(this); } }
       return new A().m();`,
    );
    expect(ops.some((line) => /\b[0-9]+ 1$/.test(line))).toBe(true);
  });

  it("多层嵌套类访问外层私有字段编码对应深度", () => {
    const ops = privateOps(
      `class A { #x = 7; m() {
         class B { n() {
           class C { p(o) { return o.#x; } }
           return new C().p(this);
         } }
         return new B().n();
       } }
       return new A().m();`,
    );
    expect(ops.some((line) => /\b[0-9]+ 2$/.test(line))).toBe(true);
  });
});

describe("私有成员可见性与常量键静态化的差分语义", () => {
  it("本类与嵌套类读写外层私有字段与原生一致", () => {
    const bodies = [
      `class A { #x = 1; m() { this.#x += 2; return this.#x; } }
       return new A().m();`,
      `class A { #x = 1; m() {
         class B { n(o) { o.#x = 5; return o.#x; } }
         return new B().n(this) + this.#x;
       } }
       return new A().m();`,
      `class A { #x = 1; #y = 2; m() {
         class B { n(o) { [o.#x, o.#y] = [o.#y, o.#x]; return o.#x; } }
         return new B().n(this) + this.#y;
       } }
       return new A().m();`,
      `class A { #x = 1; m() {
         class B { n(o) { return #x in o; } }
         return new B().n(this);
       } }
       return new A().m();`,
      `class A { #x = 1; m() {
         class B { n(o) { return #x in o; } }
         return new B().n(new A());
       } }
       return new A().m();`,
    ];
    for (const body of bodies) {
      expectVMMatchesNative(`function f(){ ${body} }`);
    }
  });

  it("同一次类求值的两次实例化互不串味", () => {
    const body = `function make() { return class { #x = 1; m(o) { return o.#x; } } }
      const A = make(); const B = make();
      return [new A().m(new A()), new B().m(new B())];`;
    expectVMMatchesNative(`function f(){ ${body} }`);
    expectVMThrows(
      `function f(){ ${body.replace("return [new A().m(new A()), new B().m(new B())];", "return new A().m(new B());")} }`,
      "f",
      "TypeError",
    );
  });

  it("__bvP 同形字符串常量键与动态键行为与原生一致", () => {
    const bodies = [
      `const o = { "__bvP1": 42 }; return o["__bvP1"];`,
      `const o = { "__bvP": 7 }; return o["__bvP"];`,
      `const o = { "__bvP1": 3 }; const k = "__bvP1"; return o[k];`,
      `const o = { "__bvP1": 3 }; return o["__bvP" + "1"];`,
    ];
    for (const body of bodies) {
      expectVMMatchesNative(`function f(){ ${body} }`);
    }
    // 私有 mangled 键前缀兼容路径的行为保持不变：无自有同形键时仍按品牌校验抛错。
    expect(() =>
      runVM(
        `function f(){ class C { #x = 9; m() { return this["__bvP0"]; } } return new C().m(); }`,
        "f",
      ),
    ).toThrow(TypeError);
  });
});
