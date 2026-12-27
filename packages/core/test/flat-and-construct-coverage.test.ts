import { describe, expect, it } from "vitest";

import { BytecodeBuilder, execute } from "@byteveil/core/advanced";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

describe("扁平环境与构造路径覆盖", () => {
  it("扁平循环覆盖属性比较、索引比较与各种比较运算", () => {
    const prop = `
      function f(a, n) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          if (a.x >= i) s += a.x;
          if (a.y <= i) s += 1;
          if (a.z == i) s += 2;
          if (a.w != i) s += 3;
          if (a.q > i) s += 4;
          if (a.r < i) s += 5;
        }
        return s;
      }`;
    expectVMMatchesNative(prop, "f", [
      { x: 3, y: 1, z: 2, w: 4, q: 5, r: -1 },
      10,
    ]);

    const index = `
      function f(arr, n) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          if (arr[0] < 5) s += 1;
          if (arr[1] === arr[1]) s += 1;
          if (arr[0] !== null) s += 1;
        }
        return s;
      }`;
    expectVMMatchesNative(index, "f", [[1, 7, 3, 9], 4]);

    const nested = `
      function f(a, n) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          if (a[i].v < 2) s += 1;
        }
        return s;
      }`;
    expectVMMatchesNative(nested, "f", [[{ v: 1 }, { v: 3 }], 2]);
  });

  it("扁平循环覆盖 bigint 自增与比较", () => {
    const src = `
      function f(lim) {
        let s = 0n;
        for (let i = 0n; i < lim; i++) {
          s += i;
        }
        return s;
      }`;
    expectVMMatchesNative(src, "f", [6n]);

    const prop = `
      function f(a) {
        let s = 0n;
        for (let i = 0n; i < a.lim; i++) {
          s += i;
        }
        return s;
      }`;
    expectVMMatchesNative(prop, "f", [{ lim: 6n }]);
  });

  it("扁平比较覆盖数字索引与循环入口为假的路径", () => {
    const indexProp = `
      function f(arr) {
        let s = 0;
        for (let i = 0; i < arr[0]; i++) {
          s += i;
        }
        return s;
      }`;
    expectVMMatchesNative(indexProp, "f", [[3]]);
    expectVMMatchesNative(indexProp, "f", [[0]]);

    const emptyProp = `
      function f(a) {
        let s = 0n;
        for (let i = 0n; i < a.lim; i++) {
          s += i;
        }
        return s;
      }`;
    expectVMMatchesNative(emptyProp, "f", [{ lim: 0n }]);
  });

  it("直接构造字节码覆盖融合指令", () => {
    const b = new BytecodeBuilder();
    b.beginFunction({ name: "f", paramCount: 2, localCount: 2 });
    // local[0] = local[0] + local[1] + 2 - local[1] - 2 = local[0]
    b.addLocalToAccAndStore(0, 1);
    const ci = b.addConstant(2);
    b.addConstToAccAndStore(0, ci);
    b.subLocalToAccAndStore(0, 1);
    b.subConstToAccAndStore(0, ci);
    b.mulLocalToAccAndStore(0, 1);
    b.mulConstToAccAndStore(0, ci);
    b.divLocalToAccAndStore(0, 1);
    b.divConstToAccAndStore(0, ci);
    b.modLocalToAccAndStore(0, 1);
    b.modConstToAccAndStore(0, ci);
    b.loadLocal(0).return_();
    b.endFunction();
    expect(execute(b.build(), { args: [10, 3] })).toBe(1);

    const c = new BytecodeBuilder();
    c.beginFunction({ name: "f", paramCount: 1, localCount: 1 });
    const ci2 = c.addConstant(3);
    c.loadLocalMulConst(0, ci2);
    c.return_();
    c.endFunction();
    expect(execute(c.build(), { args: [7] })).toBe(21);
  });

  it("直接构造字节码覆盖 TDZ 写入与动态函数名键", () => {
    const b = new BytecodeBuilder();
    b.beginFunction({ name: "f", paramCount: 1, localCount: 2 });
    b.markTdz(1);
    b.loadLocal(0);
    b.storeLocal(1);
    b.loadLocal(0).return_();
    b.endFunction();
    expect(() => execute(b.build(), { args: [5] })).toThrow(ReferenceError);

    const c = new BytecodeBuilder();
    c.beginFunction({ name: "f", paramCount: 1, localCount: 2 });
    c.markTdz(1);
    c.loadLocal(0);
    c.setFunctionNameKey(1, 1);
    c.return_();
    c.endFunction();
    expect(() => execute(c.build(), { args: [function () {}] })).toThrow(
      ReferenceError,
    );
  });

  it("扁平函数覆盖栈式局部初始化与直接读取", () => {
    const src = `
      function f(a) {
        let x = a;
        return x;
      }`;
    expectVMMatchesNative(src, "f", [9]);
  });

  it("扁平环境读取/写入未初始化槽位抛出 ReferenceError", () => {
    const readTdz = `
      function f(n) {
        let s = 0;
        for (let i = 0; i < n; i++) {
          s += x;
          let x = 1;
        }
        return s;
      }`;
    expectVMThrows(readTdz, "f", "ReferenceError", [2]);

    const writeTdz = `
      function f() {
        let x = (x = 1);
        return x;
      }`;
    expectVMThrows(writeTdz, "f", "ReferenceError", []);
  });

  it("构造路径覆盖原生父类、返回对象与不可构造目标", () => {
    const nativeSuper = `
      function f() {
        class A extends Array {
          constructor() { super(1, 2, 3); }
        }
        const a = new A();
        return [a.length, a[0], a[2]];
      }`;
    expectVMMatchesNative(nativeSuper, "f", []);

    const returnObject = `
      function f() {
        class A { constructor() { this.x = 1; return { y: 2 }; } }
        return new A().y;
      }`;
    expectVMMatchesNative(returnObject, "f", []);

    const baseReturnObject = `
      function f() {
        class B { constructor() { return { y: 6 }; } }
        class C extends B { constructor() { super(); } }
        return new C().y;
      }`;
    expectVMMatchesNative(baseReturnObject, "f", []);

    const derived = `
      function f() {
        class B { constructor() { this.x = 4; } }
        class C extends B { constructor() { super(); this.y = 5; } }
        const c = new C();
        return c.x + c.y;
      }`;
    expectVMMatchesNative(derived, "f", []);

    const generator = `
      function f() {
        function* g() { yield 1; }
        return new g();
      }`;
    expectVMThrows(generator, "f", "TypeError", []);

    const asyncFn = `
      function f() {
        async function g() {}
        return new g();
      }`;
    expectVMThrows(asyncFn, "f", "TypeError", []);

    const arrow = `
      function f() {
        const g = () => 1;
        return new g();
      }`;
    expectVMThrows(arrow, "f", "TypeError", []);

    const nonConstructible = `
      function f(x) {
        return new x();
      }`;
    expectVMThrows(nonConstructible, "f", "TypeError", [{}]);
  });
});
