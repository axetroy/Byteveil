import { describe, expect, it } from "vitest";

import { expectVM, expectVMThrows, native, runVM } from "./helpers.js";

describe("STORE_CONST_LOCAL 指令融合（push-const; store-local → store-const-local）", () => {
  it("基本常量初始化", () => {
    expectVM(`function f(){ let x = 1; return x; }`, "f", 1);
  });

  it("多个常量初始化", () => {
    expectVM(
      `function f(){ let a = 1; let b = 2; let c = 3; return a + b + c; }`,
      "f",
      6,
    );
  });

  it("常量重新赋值", () => {
    expectVM(`function f(){ let x = 1; x = 42; return x; }`, "f", 42);
  });

  it("字符串常量初始化", () => {
    expectVM(`function f(){ let s = "hello"; return s; }`, "f", "hello");
  });

  it("布尔常量初始化", () => {
    expectVM(
      `function f(){ let t = true; let fl = false; return t && fl; }`,
      "f",
      false,
    );
  });

  it("null 常量初始化", () => {
    expectVM(`function f(){ let n = null; return n === null; }`, "f", true);
  });

  it("undefined 常量初始化", () => {
    expectVM(
      `function f(){ let u = undefined; return u === undefined; }`,
      "f",
      true,
    );
  });

  it("const 绑定再赋值抛 TypeError", () => {
    expectVMThrows(
      `function f(){ const x = 1; x = 2; return x; }`,
      "f",
      "TypeError",
    );
  });

  it("常量初始化后立即使用", () => {
    expectVM(`function f(){ let x = 10; let y = x + 5; return y; }`, "f", 15);
  });

  it("常量初始化在循环中", () => {
    expectVM(
      `function f(n){ let s = 0; for(let i = 0; i < n; i++){ s = s + i; } return s; }`,
      "f",
      10,
      [5],
    );
  });

  it("VM 结果与原生执行一致（差分）", () => {
    const src = `function f(){ let a = 1; let b = 2; let c = 3; a = b + c; return a; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});

describe("GET_PROPERTY_CONST_LOCAL 指令融合（get-property-const; store-local → get-property-const-local）", () => {
  it("对象常量键属性读取并赋值给局部变量", () => {
    expectVM(
      `function f(){ const obj = { a: 42 }; let x = obj.a; return x; }`,
      "f",
      42,
    );
  });

  it("多个属性读取", () => {
    expectVM(
      `function f(){ const obj = { a: 1, b: 2, c: 3 }; let x = obj.a; let y = obj.b; let z = obj.c; return x + y + z; }`,
      "f",
      6,
    );
  });

  it("字符串属性名", () => {
    expectVM(
      `function f(){ const obj = { "foo-bar": 7 }; let x = obj["foo-bar"]; return x; }`,
      "f",
      7,
    );
  });

  it("属性读取后立即使用", () => {
    expectVM(
      `function f(){ const obj = { a: 10 }; let x = obj.a; return x + 5; }`,
      "f",
      15,
    );
  });

  it("栈顶对象读取属性后写入局部变量", () => {
    expectVM(`function f(){ let x; x = ({ a: 7 }).a; return x; }`, "f", 7);
  });

  it("目标为 const 绑定时抛 TypeError，且属性求值先于抛错", () => {
    const src = `function f(){ const x = 1; const log = []; try { x = ({ get a(){ log.push("get"); return 2; } }).a; } catch (e) { log.push(e.name); } return log.join(","); }`;
    expectVM(src, "f", "get,TypeError");
  });

  it("私有成员属性读取保留品牌校验", () => {
    expectVM(
      `function f(){ class C { #x = 7; read(o){ let y; y = o.#x; return y; } } return new C().read(new C()); }`,
      "f",
      7,
    );
    expectVMThrows(
      `function f(){ class C { #x = 7; read(o){ let y; y = o.#x; return y; } } return new C().read({}); }`,
      "f",
      "TypeError",
    );
  });

  it("VM 结果与原生执行一致（差分）", () => {
    const src = `function f(){ const obj = { a: 1, b: 2 }; let x = obj.a; let y = obj.b; return x + y; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});

describe("GET_PROPERTY_LOCAL_CONST_STORE 指令融合（load-local; get-property-const; store-local → get-property-local-const-store）", () => {
  it("局部对象的常量键属性读取并赋值给另一个局部变量", () => {
    expectVM(
      `function f(){ let obj = { a: 42 }; let x = obj.a; return x; }`,
      "f",
      42,
    );
  });

  it("多个属性读取", () => {
    expectVM(
      `function f(){ let obj = { a: 1, b: 2, c: 3 }; let x = obj.a; let y = obj.b; let z = obj.c; return x + y + z; }`,
      "f",
      6,
    );
  });

  it("嵌套对象属性", () => {
    expectVM(
      `function f(){ let outer = { inner: { value: 99 } }; let x = outer.inner.value; return x; }`,
      "f",
      99,
    );
  });

  it("属性读取后重新赋值", () => {
    expectVM(
      `function f(){ let obj = { a: 1 }; let x = obj.a; obj.a = 5; return [x, obj.a]; }`,
      "f",
      [1, 5],
    );
  });

  it("赋值形态触发融合语义", () => {
    expectVM(
      `function f(){ let obj = { a: 42 }; let x; x = obj.a; return x; }`,
      "f",
      42,
    );
  });

  it("源对象处于 TDZ 时抛 ReferenceError", () => {
    expectVMThrows(
      `function f(){ let x; x = obj.a; let obj = { a: 1 }; return x; }`,
      "f",
      "ReferenceError",
    );
  });

  it("错误对象读取属性抛 TypeError", () => {
    expectVMThrows(
      `function f(){ let obj = null; let x; x = obj.a; return x; }`,
      "f",
      "TypeError",
    );
  });

  it("VM 结果与原生执行一致（差分）", () => {
    const src = `function f(){ let obj = { a: 1, b: 2 }; let x = obj.a; let y = obj.b; return x + y; }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });
});
