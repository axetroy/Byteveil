import { describe, expect, it } from "vitest";

import { compile, createRuntime, disassemble, serialize } from "@byteveil/core";

import { expectVM, expectVMThrows } from "./helpers.js";

describe("P0 语义修复", () => {
  it("解构赋值写外层绑定使用 store-up 且语义正确", () => {
    const source =
      "function outer(o){ let x; function f(){ ({x} = o); return x; } return f(); }";
    const { module } = compile(source, {
      functionName: "outer",
      sourceType: "script",
    });
    const text = disassemble(module);
    expect(text).toContain("STORE_UP 1");
    expect(
      createRuntime(serialize(module)).call(0, [{ x: 9 }], undefined),
    ).toBe(9);
  });

  it("对象剩余模式可用于解构赋值", () => {
    const source =
      "function f(o){ let a, rest; ({a, ...rest} = o); return [a, rest]; }";
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(
      createRuntime(serialize(module)).call(
        0,
        [{ a: 1, b: 2, c: 3 }],
        undefined,
      ),
    ).toEqual([1, { b: 2, c: 3 }]);
  });

  it("const 赋值在编译期被拒绝", () => {
    for (const source of [
      "function f(){ const x=1; x=2; }",
      "function f(){ const x=1; x++; }",
    ]) {
      expect(() =>
        compile(source, { functionName: "f", sourceType: "script" }),
      ).toThrow(/Assignment to constant variable/);
    }
  });

  it("解构赋值中的 const 写入在运行时抛 TypeError", () => {
    expectVMThrows(
      `function f(){ const x=1; ({a:{x}}={a:{x:2}}); }`,
      "f",
      "TypeError",
    );
  });

  it("super 属性赋值（含计算键与复合）与原生一致", () => {
    expectVM(
      `function f(){ class A {} class B extends A { m(){ super.x = 5; return this.x; } } return new B().m(); }`,
      "f",
      5,
    );
    expectVM(
      `function f(){ class A {} class B extends A { m(){ const k='x'; super[k] = 7; return this.x; } } return new B().m(); }`,
      "f",
      7,
    );
    // super.x 从父原型读取（构造器的 this.x 不在原型上），故 undefined + 4 = NaN。
    expectVM(
      `function f(){ class A { constructor(){ this.x=1; } } class B extends A { m(){ super.x += 4; return this.x; } } return new B().m(); }`,
      "f",
      NaN,
    );
  });

  it("delete super.x 在运行时抛 ReferenceError", () => {
    expectVMThrows(
      `function f(){ class A {} class B extends A { constructor(){ super(); delete super.x; } } return new B(); }`,
      "f",
      "ReferenceError",
    );
  });

  it("块内函数声明的闭包与调用共享同一绑定", () => {
    expectVM(
      `function f(one){ let x = 2; { let z = one + 3; const v = one + 5; function g(){ return [one, x, z, v]; } return g(); } }`,
      "f",
      [5, 2, 8, 10],
      [5],
    );
    expectVM(
      `function f(n){ function fact(x){ return x <= 1 ? 1 : x * fact(x - 1); } return fact(n); }`,
      "f",
      120,
      [5],
    );
  });

  it("字面量 eval 的 var 声明内联到当前作用域", () => {
    expectVM(`function f(){ eval('var z = 7;'); return z; }`, "f", 7);
    expectVM(`function f(){ return eval('1 + 2'); }`, "f", 3);
  });
});
