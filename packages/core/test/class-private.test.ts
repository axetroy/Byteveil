import { describe, it } from "vitest";

import { expectVM, expectVMMatchesNative, expectVMThrows } from "./helpers.js";

describe("私有成员 #x（字段 / 方法 / 静态）", () => {
  it("私有实例字段读写", () => {
    const src = `
      function f() {
        class C {
          #x = 1;
          get() { return this.#x; }
          add(v) { this.#x += v; }
        }
        var c = new C();
        c.add(4);
        return c.get();
      }`;
    expectVM(src, "f", 5);
  });

  it("私有方法", () => {
    const src = `
      function f() {
        class C {
          #x = 5;
          #d() { return this.#x * 2; }
          get() { return this.#d(); }
        }
        return new C().get();
      }`;
    expectVM(src, "f", 10);
  });

  it("私有字段捕获外层变量", () => {
    const src = `
      function f() {
        var base = 10;
        class C {
          #x = base + 1;
          get() { return this.#x; }
        }
        return new C().get();
      }`;
    expectVM(src, "f", 11);
  });

  it("多个私有字段 + 写入", () => {
    const src = `
      function f() {
        class C {
          #a = 1;
          #b = 2;
          sum() { return this.#a + this.#b; }
          setB(v) { this.#b = v; }
        }
        var c = new C();
        c.setB(10);
        return c.sum();
      }`;
    expectVM(src, "f", 11);
  });

  it("私有静态字段", () => {
    const src = `
      function f() {
        class C {
          static #s = 1;
          static bump() { C.#s += 1; return C.#s; }
        }
        C.bump();
        return C.bump();
      }`;
    expectVM(src, "f", 3);
  });

  it("派生类继承父类私有字段", () => {
    const src = `
      function f() {
        class A {
          #x = 1;
          get() { return this.#x; }
        }
        class B extends A {}
        return new B().get();
      }`;
    expectVM(src, "f", 1);
  });

  it("两个类各自 #v 互不干扰", () => {
    const src = `
      function f() {
        class A { #v = 1; g() { return this.#v; } }
        class B { #v = 9; g() { return this.#v; } }
        return [new A().g(), new B().g()];
      }`;
    expectVM(src, "f", [1, 9]);
  });

  it("品牌检查：非类实例访问私有字段抛 TypeError", () => {
    const src = `
      function f() {
        class C {
          #x = 1;
          read(o) { return o.#x; }
        }
        var c = new C();
        try {
          c.read({});
          return "no-throw";
        } catch (e) {
          return e instanceof TypeError ? "threw-type" : "threw-other";
        }
      }`;
    expectVM(src, "f", "threw-type");
  });

  it("声明前写入私有字段抛 TypeError", () => {
    // 字段按声明序初始化：`#x` 尚未安装到实例时写入应抛 TypeError。
    const src = `
      function f() {
        class C {
          y = this.#x = 1;
          #x;
        }
        new C();
      }`;
    expectVMThrows(src, "f", "TypeError");
  });

  it("声明前读取私有字段抛 TypeError", () => {
    const src = `
      function f() {
        class C {
          y = this.#x;
          #x = 1;
        }
        new C();
      }`;
    expectVMThrows(src, "f", "TypeError");
  });

  it("无初始化器的私有字段已安装品牌", () => {
    // `#x;` 等价于 `#x = undefined`，其后可正常读写。
    const src = `
      function f() {
        class C {
          #x;
          get() { return this.#x; }
          set(v) { this.#x = v; }
        }
        var c = new C();
        c.set(7);
        return c.get();
      }`;
    expectVM(src, "f", 7);
  });

  it("同名私有字段被嵌套类遮蔽时写父实例抛 TypeError", () => {
    const src = `
      function f() {
        class Outer {
          #x = 42;
          inner() {
            var self = this;
            return class extends Outer {
              #x = "inner";
              write() { self.#x = 1; }
            };
          }
        }
        var Inner = new Outer().inner();
        new Inner().write();
      }`;
    expectVMThrows(src, "f", "TypeError");
  });

  it("私有方法名", () => {
    const src = `
      function f() {
        class C {
          #method() {}
          getPrivateMethod() { return this.#method; }
        }
        return new C().getPrivateMethod().name;
      }`;
    expectVM(src, "f", "#method");
  });

  it("私有静态字段的匿名函数名", () => {
    const src = `
      function f() {
        class C {
          static #field = () => 'Test262';
          static accessPrivateField() { return this.#field; }
        }
        return C.accessPrivateField().name;
      }`;
    expectVM(src, "f", "#field");
  });

  it("只有 setter 的私有访问器读取抛 TypeError", () => {
    // PrivateFieldGet 对缺少 [[Get]] 的访问器要求抛 TypeError，而非返回 undefined。
    const src = `
      function f() {
        var setterCalls = 0;
        class C {
          set #f(v) { setterCalls++; }
          getAccess() { return this.#f; }
        }
        var c = new C();
        try {
          c.getAccess();
        } catch (e) {
          return [e instanceof TypeError, setterCalls];
        }
        return ["no throw", setterCalls];
      }`;
    expectVMMatchesNative(src, "f");
    expectVM(src, "f", [true, 0]);
  });

  it("私有实例 / 静态字段存放函数可调用", () => {
    const src = `
      function f() {
        class C {
          static #s = () => 'outer';
          #i = function () { return 7; };
          static s() { return this.#s(); }
          i() { return this.#i(); }
        }
        var c = new C();
        return [C.s(), c.i()];
      }`;
    expectVMMatchesNative(src, "f");
    expectVM(src, "f", ["outer", 7]);
  });

  it("解构 / 循环目标写入私有字段", () => {
    const src = `
      function f() {
        class C {
          #x;
          m() {
            [this.#x] = [7];
            ({ a: this.#x } = { a: 8 });
            for (this.#x of [9]);
            return this.#x;
          }
        }
        return new C().m();
      }`;
    expectVMMatchesNative(src, "f");
    expectVM(src, "f", 9);
  });

  it("解构写入私有字段于非法接收者抛 TypeError", () => {
    const src = `
      function f() {
        class C {
          #x;
          m() { [this.#x] = [1]; }
        }
        C.prototype.m.call({});
      }`;
    expectVMThrows(src, "f", "TypeError");
  });
});

describe("类字段定义语义", () => {
  it("计算属性名在类定义时立即 ToPropertyKey", () => {
    // @@toPrimitive 不可调用 / 返回值非法时，类定义阶段就必须抛 TypeError，
    // 不能推迟到实例化或字段初始化。
    const src = `
      function f() {
        var results = [];
        for (var key of [
          { [Symbol.toPrimitive]: {} },
          { [Symbol.toPrimitive]: 42 },
        ]) {
          try {
            class C { [key] = 1; }
            results.push("no throw");
          } catch (e) {
            results.push(e instanceof TypeError);
          }
        }
        return results;
      }`;
    expectVMMatchesNative(src, "f");
    expectVM(src, "f", [true, true]);
  });

  it("静态字段定义 prototype 抛 TypeError", () => {
    const src = `
      function f() {
        var results = [];
        try {
          class A { static ['prototype'] = 42; }
          results.push("no throw");
        } catch (e) { results.push(e instanceof TypeError); }
        var x = "prototype";
        try {
          class B { static [x]; }
          results.push("no throw");
        } catch (e) { results.push(e instanceof TypeError); }
        return results;
      }`;
    expectVMMatchesNative(src, "f");
    expectVM(src, "f", [true, true]);
  });

  it("冻结对象上的实例字段定义抛 TypeError", () => {
    const src = `
      function f() {
        class C { a = Object.freeze(this); b = 1; }
        try { new C(); } catch (e) { return e instanceof TypeError; }
        return false;
      }`;
    expectVMMatchesNative(src, "f");
    expectVM(src, "f", true);
  });

  it("严格模式赋值只读属性抛错，非严格静默失败", () => {
    const src = `
      function f() {
        var obj = Object.freeze({ x: 1 });
        var out = [];
        (function () {
          "use strict";
          try { obj.x = 2; out.push("no throw"); }
          catch (e) { out.push(e instanceof TypeError); }
        })();
        (function () { obj.x = 3; out.push(obj.x); })();
        return out;
      }`;
    expectVMMatchesNative(src, "f");
    expectVM(src, "f", [true, 1]);
  });
});
