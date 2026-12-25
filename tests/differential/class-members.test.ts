/**
 * 差分：类成员安装专用指令。
 *
 * 方法 / 访问器 / constructor 占位不再在运行时拼装描述符对象并经全局
 * `Object.defineProperty` 安装，而是由类专用的特性处理器按编译期已知的
 * 属性特征直接定义。这里校验：
 * - 描述符特征与原型 / 类句柄上的属性顺序与原生一致；
 * - 计算键（含 Symbol）、同名重复方法、私有方法与访问器、继承路径仍正确；
 * - 不再依赖可被改写或缺失的全局 Object；
 * - 常量池重排后属性键仍被正确回填。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";
import { executeFunction, permuteConstantPool } from "@byteveil/core/advanced";

function nativeRun(
  source: string,
  name: string,
  args: unknown[] = [],
): unknown {
  const fn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  return fn(...args);
}

function vmRun(
  source: string,
  name: string,
  args: unknown[] = [],
  globalObject?: object,
): unknown {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return executeFunction(module, 0, { args, globalObject });
}

function expectVMMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
): void {
  expect(vmRun(source, name, args)).toEqual(nativeRun(source, name, args));
}

describe("差分：类成员安装", () => {
  it("方法 / 访问器 / constructor 描述符与属性顺序与原生一致", () => {
    const src = `function f() {
      class C {
        constructor() { this._v = 1; }
        a() { return this._v; }
        get x() { return this._v; }
        set x(v) { this._v = v; }
        static s() { return 10; }
        static get g() { return 20; }
      }
      const c = new C();
      c.x = 5;
      const md = Object.getOwnPropertyDescriptor(C.prototype, "a");
      const xd = Object.getOwnPropertyDescriptor(C.prototype, "x");
      const cd = Object.getOwnPropertyDescriptor(C.prototype, "constructor");
      const sg = Object.getOwnPropertyDescriptor(C, "g");
      return [
        Object.getOwnPropertyNames(C.prototype),
        Object.getOwnPropertyNames(C),
        c.a(), c.x, C.s(), C.g,
        md.writable, md.enumerable, md.configurable,
        typeof xd.get, typeof xd.set, xd.enumerable, xd.configurable,
        typeof cd.value, cd.writable, cd.enumerable, cd.configurable,
        typeof sg.get, typeof sg.set, sg.enumerable, sg.configurable,
      ];
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("计算键（含 Symbol）与同名重复方法", () => {
    const src = `function f(k) {
      let n = 0;
      class C {
        [k]() { return "m:" + k; }
        [Symbol.toStringTag]() { return "tag"; }
        dup() { return 1; }
        dup() { return 2; }
        get [k + "g"]() { return ++n; }
        set [k + "g"](v) { n = v; }
      }
      const c = new C();
      c[k + "g"] = 9;
      return [
        c[k](), c[k + "g"], c.dup(),
        typeof C.prototype[Symbol.toStringTag],
        Object.getOwnPropertyNames(C.prototype).join(","),
      ];
    }`;
    expectVMMatchesNative(src, "f", ["key"]);
  });

  it("私有方法与私有访问器仍正确安装", () => {
    const src = `function f() {
      class C {
        #x = 1;
        #m() { return this.#x; }
        get #g() { return this.#x * 2; }
        set #g(v) { this.#x = v; }
        run() {
          const a = this.#m();
          const b = this.#g;
          this.#g = 5;
          return [a, b, this.#x];
        }
      }
      return new C().run();
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("继承类的方法 / 访问器与 super 继续一致", () => {
    const src = `function f() {
      class A {
        constructor(x) { this.x = x; }
        m() { return this.x; }
        get g() { return this.x + 1; }
        static s() { return 2; }
      }
      class B extends A {
        constructor(x) { super(x); this.y = 3; }
        m() { return super.m() + 10; }
        get g() { return super.g + 1; }
        static s() { return super.s() + 5; }
      }
      const b = new B(4);
      return [b.m(), b.g, B.s()];
    }`;
    expectVMMatchesNative(src, "f");
  });

  it("循环中反复建类（每次独立原型与描述符）与原生一致", () => {
    const src = `function f(n) {
      let sum = 0;
      for (let i = 0; i < n; i++) {
        class C {
          constructor() { this.x = i; }
          m() { return this.x; }
          get g() { return this.x * 2; }
          set g(v) { this.x = v; }
        }
        const c = new C();
        c.g = i + 1;
        sum += c.m() + c.g;
      }
      return sum;
    }`;
    expectVMMatchesNative(src, "f", [5]);
  });

  it("编译产物使用类成员安装指令，不再拼装描述符或读取全局 Object", () => {
    const { module } = compile(
      `function f() {
        class C {
          constructor() {}
          m() {}
          static s() {}
          get x() { return 1; }
          set x(v) {}
        }
        return new C();
      }`,
      { functionName: "f", sourceType: "script" },
    );
    const asm = disassemble(module);
    expect(asm).toContain("DEFINE_CLASS_METHOD");
    expect(asm).toContain("DEFINE_CLASS_GETTER");
    expect(asm).toContain("DEFINE_CLASS_SETTER");
    expect(asm).toContain("DEFINE_CLASS_CONSTRUCTOR");
    for (const key of [
      "Object",
      "defineProperty",
      "writable",
      "enumerable",
      "configurable",
      "value",
    ]) {
      expect(module.constants).not.toContain(key);
    }
  });

  it("全局对象缺少 Object 时仍能安装类成员", () => {
    const src = `function f() {
      class C {
        constructor() {}
        m() { return 1; }
        static s() { return 2; }
        get x() { return 3; }
        set x(v) { this._x = v; }
      }
      const c = new C();
      c.x = 7;
      return [c.m(), C.s(), c.x, c._x];
    }`;
    expect(vmRun(src, "f", [], { Object: undefined })).toEqual([1, 2, 3, 7]);
    expect(nativeRun(src, "f")).toEqual([1, 2, 3, 7]);
  });

  it("常量池重排后类成员安装仍读取正确常量", () => {
    const src = `function f(k) {
      class C {
        m() { return 1; }
        [k]() { return 2; }
        get x() { return 3; }
        set x(v) {}
        static s() { return 4; }
      }
      const c = new C();
      c.x = c.x + 1;
      return [c.m(), c[k](), c.x, C.s()];
    }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    const native = new Function(`${src}\nreturn f;`)() as (
      k: string,
    ) => unknown;
    const expected = native("z");
    for (const seed of [1, 7, 42]) {
      const permuted = permuteConstantPool(module, seed);
      expect(executeFunction(permuted, 0, { args: ["z"] })).toEqual(expected);
    }
  });
});
