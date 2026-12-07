import { describe, it } from "vitest";

import { expectVM, expectVMThrows } from "./helpers.js";

describe("类私有名作用域与类名词法绑定", () => {
  it("嵌套函数访问外层类私有字段", () => {
    expectVM(
      `function f(){ var C = class { #f = 'Test262'; method(){ let self = this; function inner(){ return self.#f; } return inner(); } }; return new C().method(); }`,
      "f",
      "Test262",
    );
    expectVMThrows(
      `function f(){ var C = class { #f = 1; method(){ return this.#f; } }; return C.prototype.method.call({}); }`,
      "f",
      "TypeError",
    );
  });

  it("嵌套类访问外层类私有字段", () => {
    expectVM(
      `function f(){ var C = class { #outer = 'ok'; B = class { method(o){ return o.#outer; } } }; var c = new C(); return new c.B().method(c); }`,
      "f",
      "ok",
    );
  });

  it("静态块可访问私有字段，并按声明序执行", () => {
    expectVM(
      `function f(){ var probe; class C { static #t = 'private'; static { probe = C.#t; } } return probe; }`,
      "f",
      "private",
    );
    expectVM(
      `function f(){ var log = []; class C { static #x = 1; static { log.push(C.#x); } static #y = 2; static { log.push(C.#y); } } return log.join(','); }`,
      "f",
      "1,2",
    );
  });

  it("命名类表达式的内部类名绑定独立且不可变", () => {
    expectVM(
      `function f(){ var C = 'outside'; var cls = class C { method(){ return C; } }; return cls.prototype.method() === cls; }`,
      "f",
      true,
    );
    expectVM(
      `function f(){ var C = 'outside'; var cls = class C {}; return C; }`,
      "f",
      "outside",
    );
    expectVMThrows(
      `function f(){ var cls = class C { modify(){ C = null; } }; return cls.prototype.modify(); }`,
      "f",
      "TypeError",
    );
  });

  it("命名类声明在静态方法内仍解析到自身", () => {
    expectVM(
      `function f(){ class C { static get(){ return C; } } return C.get() === C; }`,
      "f",
      true,
    );
  });

  it("#x in obj：私有名存在性检查", () => {
    expectVM(
      `function f(){ class C { #field; static isIn(v){ return #field in v; } } return [C.isIn({}), C.isIn(new C())]; }`,
      "f",
      [false, true],
    );
    expectVM(
      `function f(){ class C { #m(){} static isIn(v){ return #m in v; } } return [C.isIn({}), C.isIn(new C())]; }`,
      "f",
      [false, true],
    );
    expectVMThrows(
      `function f(){ class C { #x; static isIn(v){ return #x in v; } } return C.isIn(1); }`,
      "f",
      "TypeError",
    );
  });

  it("类的 name 属性：命名 / 匿名 / NamedEvaluation", () => {
    expectVM(
      `function f(){ return Object.getOwnPropertyDescriptor(class {}, 'name').value; }`,
      "f",
      "",
    );
    expectVM(
      `function f(){ return Object.getOwnPropertyDescriptor(class cls {}, 'name').value; }`,
      "f",
      "cls",
    );
    expectVM(`function f(){ var D = class {}; return D.name; }`, "f", "D");
  });

  it("嵌套类方法可调用外层类的私有方法", () => {
    expectVM(
      `function f(){ var C = class { #m(){ return 7; } B = class { n(o){ return o.#m(); } } }; var c = new C(); return new c.B().n(c); }`,
      "f",
      7,
    );
  });
});
