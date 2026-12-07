import { describe, it } from "vitest";

import { expectVM, expectVMThrows } from "./helpers.js";

describe("生成器 / 异步函数的不可构造性与类内部属性", () => {
  it("生成器函数不可用 new 构造", () => {
    expectVMThrows(
      `function f(){ function* g(){ yield 1; } return new g(); }`,
      "f",
      "TypeError",
    );
    expectVM(
      `function f(){ function* g(){ yield 1; yield 2; } return [...g()].join(','); }`,
      "f",
      "1,2",
    );
  });

  it("异步函数不可用 new 构造", () => {
    expectVMThrows(
      `function f(){ async function a(){} return new a(); }`,
      "f",
      "TypeError",
    );
  });

  it("类句柄的内部元数据不出现在自有属性名中", () => {
    expectVM(
      `function f(){ class A { static a(){} static b(){} } return Object.getOwnPropertyNames(A).filter(n => n.startsWith('__byteveil') || n === 'ctor' || n === 'ctorEnv' || n === 'superCtor'); }`,
      "f",
      [],
    );
  });
});
