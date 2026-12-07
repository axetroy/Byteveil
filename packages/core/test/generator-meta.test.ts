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

  it("生成器函数的 prototype 造型", () => {
    expectVM(
      `function f(){ return Object.getOwnPropertyNames(function*() {}.prototype).length; }`,
      "f",
      0,
    );
    expectVM(
      `function f(){ function h(){} var g = function*() {}; return Object.getPrototypeOf(Object.getPrototypeOf(g)) === Object.getPrototypeOf(h); }`,
      "f",
      true,
    );
    expectVM(
      `function f(){ var g = function*() {}; var GP = Object.getPrototypeOf(g).prototype; g.prototype = null; return Object.getPrototypeOf(g()) === GP; }`,
      "f",
      true,
    );
  });

  it("yield* 原样透传内层迭代器结果对象", () => {
    expectVM(
      `function f(){
        var n = 0;
        var vals = [{value:1},{value:8},{value:undefined,done:true}];
        var iterator = { next: function(){ return vals[n++]; } };
        iterator[Symbol.iterator] = function(){ return iterator; };
        function* g(){ yield* iterator; }
        var it = g();
        var a = it.next(), b = it.next(), c = it.next();
        return [a.value, a.done === undefined, b.value, c.done, c.value];
      }`,
      "f",
      [1, true, 8, true, undefined],
    );
  });
});
