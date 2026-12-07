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

  it("生成器实例继承自身函数的 prototype，并可 instanceof", () => {
    expectVM(
      `function f(){ var g = function*() {}; return Object.getPrototypeOf(g()) === g.prototype; }`,
      "f",
      true,
    );
    expectVM(
      `function f(){ var g = function*() {}; return g() instanceof g; }`,
      "f",
      true,
    );
  });

  it("非严格生成器方法单独调用时 this 为全局对象", () => {
    expectVM(
      `function f(){
        var global = (function(){ return this; }());
        var seen;
        var method = { *m(){ seen = this; } }.m;
        method().next();
        return seen === global;
      }`,
      "f",
      true,
    );
  });

  it("生成器方法同样拥有 prototype 且继承 %GeneratorFunction%.prototype", () => {
    expectVM(
      `function f(){ var method = { *m() {} }.m; var GP = Object.getPrototypeOf(function*(){}).prototype; return Object.getPrototypeOf(method.prototype) === GP; }`,
      "f",
      true,
    );
  });

  it("async 函数与 async 箭头函数继承 %AsyncFunction%.prototype", () => {
    expectVM(
      `function f(){ var Base = Object.getPrototypeOf(async function(){}); var a = async function(){}; var arrow = async () => {}; return [Object.getPrototypeOf(a) === Base, Object.getPrototypeOf(arrow) === Base]; }`,
      "f",
      [true, true],
    );
  });

  it("async 生成器拥有独立的原型对象", () => {
    expectVM(
      `function f(){
        var fn = async function* () {};
        var AsyncGeneratorPrototype = Object.getPrototypeOf(fn.prototype);
        fn.prototype = undefined;
        var ok1 = Object.getPrototypeOf(fn()) === AsyncGeneratorPrototype;
        fn.prototype = 1;
        return ok1 && Object.getPrototypeOf(fn()) === AsyncGeneratorPrototype;
      }`,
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

  it("return() 触发 finally，且不进入 catch", () => {
    expectVM(
      `function f(){
        var log = [];
        function* g(){
          try { yield 1; }
          catch (e) { log.push('catch'); }
          finally { log.push('finally'); }
        }
        var it = g(); it.next();
        var r = it.return(99);
        return [r.value, r.done, log.join(',')];
      }`,
      "f",
      [99, true, "finally"],
    );
  });

  it("嵌套 finally 按内到外顺序执行", () => {
    expectVM(
      `function f(){
        var log = [];
        function* g(){
          try { try { yield 1; } finally { log.push('inner'); } }
          finally { log.push('outer'); }
        }
        var it = g(); it.next();
        var r = it.return(7);
        return [r.value, log.join(',')];
      }`,
      "f",
      [7, "inner,outer"],
    );
  });

  it("finally 内的 return 覆盖完成值", () => {
    expectVM(
      `function f(){
        function* g(){ try { yield 1; } finally { return 2; } }
        var it = g(); it.next();
        var r = it.return(9);
        return [r.value, r.done];
      }`,
      "f",
      [2, true],
    );
  });

  it("首次 next 前 return 不执行函数体", () => {
    expectVM(
      `function f(){
        var ran = false;
        function* g(){ ran = true; yield 1; }
        var r = g().return(3);
        return [r.value, r.done, ran];
      }`,
      "f",
      [3, true, false],
    );
  });

  it("return() 在 finally 内的 yield 处暂停后继续", () => {
    expectVM(
      `function f(){
        var log = [];
        function* g(){
          try { yield 1; }
          finally { yield 2; log.push('finally'); }
        }
        var it = g(); it.next();
        var a = it.return(9), b = it.next();
        return [a.value, a.done, b.value, b.done, log.join(',')];
      }`,
      "f",
      [2, false, 9, true, "finally"],
    );
  });

  it("yield* 的 return 完成委托给内层 return()", () => {
    expectVM(
      `function f(){
        var received, callCount = 0;
        var inner = {
          next: function(){ return { value: 1, done: false }; },
          return: function(v){ received = v; callCount++; return { done: true, value: 333 }; }
        };
        inner[Symbol.iterator] = function(){ return inner; };
        function* g(){ yield* inner; }
        var it = g(); it.next();
        var r = it.return(222);
        return [r.value, r.done, received, callCount];
      }`,
      "f",
      [333, true, 222, 1],
    );
  });

  it("yield* 的 throw 完成委托给内层 throw()", () => {
    expectVM(
      `function f(){
        var received, assigned;
        var inner = {
          next: function(){ return { value: 1, done: false }; },
          throw: function(v){ received = v; return { done: true, value: 444 }; }
        };
        inner[Symbol.iterator] = function(){ return inner; };
        function* g(){ assigned = yield* inner; }
        var it = g(); it.next();
        var r = it.throw(777);
        return [r.value, r.done, received, assigned];
      }`,
      "f",
      [undefined, true, 777, 444],
    );
  });
});
