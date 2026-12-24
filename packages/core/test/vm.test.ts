import { describe, expect, it } from "vitest";

import { AcornParserAdapter, collectFunctions, compile } from "@byteveil/core";
import {
  IRBuilder,
  ROP,
  ScopeAnalyzer,
  collectUsedRegOpcodes,
  compileRegisterFunctionNode,
  compileRegisterIR,
  compileRegisterIRs,
  createFeedbackVector,
  decodeRegModule,
  decodeRegModuleBinary,
  disassembleRegModule,
  encodeRegModuleBinary,
  executeRegModule,
  getModuleFeedbackVector,
  resetModuleFeedbackVector,
  serializeRegModule,
  validateRegModule,
} from "@byteveil/core/advanced";

function compileReg(source: string) {
  const { ir } = compile(source);
  return compileRegisterIR(ir);
}

/** 构造包含嵌套闭包的多函数寄存器模块（未经中端优化，保留原始 IR）。 */
function compileClosureReg(source: string) {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "module",
    ecmaVersion: "latest",
    preserveComments: true,
  });
  const fn = collectFunctions(ast)[0]!;
  const analyzer = new ScopeAnalyzer();
  analyzer.analyze(fn, false, false);
  const irs = analyzer.allFunctions.map((analyzed) => {
    const builder = new IRBuilder(analyzed, analyzed.fn);
    builder.compileBody();
    return builder.build();
  });
  return compileRegisterIRs(irs);
}

/** 以全局代码模式编译并降级单个入口函数（覆盖 declare/set/find global 等指令）。 */
function compileGlobalReg(source: string) {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "script",
    ecmaVersion: "latest",
  });
  const fn = ast.body[0] as never;
  const { ir } = compileRegisterFunctionNode(fn, 0, false, true);
  return compileRegisterIR(ir);
}

/** 构造调用反馈测试：new 传入的宿主构造器。 */
function compileClsCtor() {
  const { ir } = compile(`function f(Ctor, v) { return new Ctor(v); }`);
  return compileRegisterIR(ir);
}

function nativeFn(source: string): (...args: unknown[]) => unknown {
  // 测试里用真实 JS 做差分对照。
  return new Function(`return (${source})`)() as (
    ...args: unknown[]
  ) => unknown;
}

/** 差分捕获：同时对比正常返回值、抛出异常类型与被修改的副作用参数。 */
function captureThrown(err: unknown): unknown {
  if (typeof err === "object" && err !== null) {
    const e = err as { name?: unknown };
    return { thrown: true, name: String(e.name ?? "Error") };
  }
  return { thrown: true, primitive: err };
}

function captureSync(fn: () => unknown): unknown {
  try {
    return { thrown: false, value: fn() };
  } catch (err) {
    return captureThrown(err);
  }
}

async function captureAsync(fn: () => unknown): Promise<unknown> {
  try {
    return { thrown: false, value: await fn() };
  } catch (err) {
    return captureThrown(err);
  }
}

function expectSameSync(source: string, makeArgs: () => unknown[] = () => []) {
  const mod = compileClosureReg(source);
  const nativeArgs = makeArgs();
  const vmArgs = makeArgs();
  const nativeOutcome = captureSync(() => nativeFn(source)(...nativeArgs));
  const vmOutcome = captureSync(() => executeRegModule(mod, 0, vmArgs));
  expect(vmOutcome).toEqual(nativeOutcome);
  expect(vmArgs).toEqual(nativeArgs);
}

async function expectSameAsync(
  source: string,
  makeArgs: () => unknown[] = () => [],
) {
  const mod = compileClosureReg(source);
  const nativeArgs = makeArgs();
  const vmArgs = makeArgs();
  const nativeOutcome = await captureAsync(() =>
    nativeFn(source)(...nativeArgs),
  );
  const vmOutcome = await captureAsync(() => executeRegModule(mod, 0, vmArgs));
  expect(vmOutcome).toEqual(nativeOutcome);
  expect(vmArgs).toEqual(nativeArgs);
}

describe("寄存器式 VM", () => {
  it("执行算术循环：for + let + 累加", () => {
    const source = `function sum(n) {
      let s = 0;
      for (let i = 0; i < n; i++) s += i;
      return s;
    }`;
    const mod = compileReg(source);
    expect(executeRegModule(mod, 0, [10])).toBe(nativeFn(source)(10));
    expect(executeRegModule(mod, 0, [100])).toBe(4950);
  });

  it("跨块存活的栈值（三元表达式）被搬到边界寄存器", () => {
    const source = `function f(a, b) {
      return a * b + (a > b ? 1 : 2);
    }`;
    const mod = compileReg(source);
    const fn = nativeFn(source);
    for (const [a, b] of [
      [3, 2],
      [2, 5],
      [-1, -2],
    ]) {
      expect(executeRegModule(mod, 0, [a, b])).toBe(fn(a, b));
    }
  });

  it("支持属性读取、对象与数组字面量", () => {
    const prop = `function g(o) { return o.x + 1; }`;
    const propMod = compileReg(prop);
    expect(executeRegModule(propMod, 0, [{ x: 41 }])).toBe(42);

    const literal = `function k(a) {
      let o = { x: a };
      let arr = [a, 2];
      return o.x + arr[0];
    }`;
    const literalMod = compileReg(literal);
    expect(executeRegModule(literalMod, 0, [20])).toBe(40);
  });

  it("支持宿主函数调用（Math.max）", () => {
    const source = `function h() { return Math.max(1, 2); }`;
    const mod = compileReg(source);
    expect(executeRegModule(mod, 0)).toBe(2);
  });

  it("支持寄存器函数句柄递归调用", () => {
    const source = `function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }`;
    const mod = compileReg(source);
    expect(executeRegModule(mod, 0, [10])).toBe(55);
    expect(executeRegModule(mod, 0, [12])).toBe(144);
  });

  it("常量、函数表与代码段可序列化往返", () => {
    const source = `function sum(n) {
      let s = 0;
      for (let i = 0; i < n; i++) s += i;
      return s;
    }`;
    const mod = compileReg(source);
    const bytes = serializeRegModule(mod);
    const restored = decodeRegModule(bytes);
    expect(restored.constants.length).toBe(mod.constants.length);
    expect(restored.functions.length).toBe(mod.functions.length);
    expect(executeRegModule(restored, 0, [10])).toBe(45);
    expect(disassembleRegModule(restored)).toContain("func #0 sum");
  });

  it("支持 new.target：普通调用 / 构造调用 / 派生类继承 newTarget", () => {
    const plain = `function f() {
      function T() { return new.target; }
      var a = T();
      var b = new T();
      return [a === undefined, b === T];
    }`;
    expect(executeRegModule(compileClosureReg(plain), 0)).toEqual([true, true]);

    const derived = `function f() {
      class A { constructor() { this.nt = new.target; } }
      class B extends A {}
      return new B().nt === B;
    }`;
    expect(executeRegModule(compileClosureReg(derived), 0)).toBe(true);
  });

  it("支持命名函数表达式 init-fn-name（只读名称绑定）", () => {
    const identity = `function f() {
      var g = function h() { return h; };
      return g() === g;
    }`;
    expect(executeRegModule(compileClosureReg(identity), 0)).toBe(true);

    const strictAssign = `function f() {
      "use strict";
      var g = function h() {
        try { h = 1; } catch (e) { return e instanceof TypeError; }
        return false;
      };
      return g();
    }`;
    expect(executeRegModule(compileClosureReg(strictAssign), 0)).toBe(
      nativeFn(strictAssign)(),
    );
    expect(executeRegModule(compileClosureReg(strictAssign), 0)).toBe(true);
  });

  it("支持模板缓存、带标签模板与冻结 raw", () => {
    const source = `function f(x) {
      var seen;
      function tag(s, v) {
        var same = seen === undefined ? true : seen === s;
        seen = s;
        return [s[0], s[1], s.raw[0], s.raw[1], v, Object.isFrozen(s), Object.isFrozen(s.raw), same];
      }
      var a = tag\`p\${x}q\`;
      var b = tag\`p\${x + 1}q\`;
      return [a, b];
    }`;
    const mod = compileClosureReg(source);
    expect(executeRegModule(mod, 0, [7])).toEqual(nativeFn(source)(7));
  });

  it("支持 set-proto-literal 的 __proto__ 字面量语义", () => {
    const source = `function f(x) {
      var p = { v: x };
      var o = { __proto__: p, y: 2 };
      var q = { __proto__: 5 };
      return [
        o.v,
        o.y,
        Object.getPrototypeOf(o) === p,
        Object.getPrototypeOf(q) === Object.prototype,
        Object.hasOwn(q, "__proto__"),
      ];
    }`;
    expect(executeRegModule(compileClosureReg(source), 0, [5])).toEqual(
      nativeFn(source)(5),
    );
  });

  it("支持 super 属性读写、类/对象访问器与动态 home", () => {
    const objectLiteral = `function f() {
      var p = { x: 1 };
      var o = {
        __proto__: p,
        get y() { return super.x + 1; },
        m() { return super.x + 2; },
      };
      return [o.y, o.m()];
    }`;
    expect(executeRegModule(compileClosureReg(objectLiteral), 0)).toEqual(
      nativeFn(objectLiteral)(),
    );

    const classGetter = `function f() {
      class A { get x() { return 1; } }
      class B extends A { get y() { return super.x + 1; } }
      return new B().y;
    }`;
    expect(executeRegModule(compileClosureReg(classGetter), 0)).toBe(
      nativeFn(classGetter)(),
    );

    const classSetter = `function f() {
      class A { set x(v) { this._x = v; } }
      class B extends A { set y(v) { super.x = v; } }
      var b = new B();
      b.y = 5;
      return b._x;
    }`;
    expect(executeRegModule(compileClosureReg(classSetter), 0)).toBe(
      nativeFn(classSetter)(),
    );
  });

  it("支持静态私有字段、品牌校验与私有访问器", () => {
    const staticPriv = `function f(v) {
      class C {
        static #x = 3;
        static getX() { return this.#x; }
        static setX(v) { this.#x = v; }
      }
      var a = C.getX();
      C.setX(v);
      return [a, C.getX()];
    }`;
    expect(executeRegModule(compileClosureReg(staticPriv), 0, [9])).toEqual(
      nativeFn(staticPriv)(9),
    );

    const inheritBad = `function f() {
      class C {
        static #x = 1;
        static get() { return this.#x; }
      }
      class D extends C {}
      try { return D.get(); } catch (e) { return e instanceof TypeError; }
    }`;
    expect(executeRegModule(compileClosureReg(inheritBad), 0)).toBe(
      nativeFn(inheritBad)(),
    );

    const privateAccessor = `function f(v) {
      class C {
        get #x() { return 4; }
        set #x(val) { this._v = val; }
        m() { return this.#x; }
        n(val) { this.#x = val; }
      }
      var c = new C();
      c.n(v);
      return [c.m(), c._v];
    }`;
    expect(
      executeRegModule(compileClosureReg(privateAccessor), 0, [8]),
    ).toEqual(nativeFn(privateAccessor)(8));
  });

  it("支持 super(...args) 展开构造并传播 new.target", () => {
    const source = `function f() {
      class A {
        constructor(a, b) { this.s = a + b; this.nt = new.target; }
      }
      class B extends A {
        constructor(arr) { super(...arr); this.t = 2; }
      }
      var b = new B([1, 2]);
      return [b.s, b.t, b.nt === B];
    }`;
    expect(executeRegModule(compileClosureReg(source), 0)).toEqual(
      nativeFn(source)(),
    );
  });

  it("支持 accum-prop-* 属性复合赋值指令与静态校验", () => {
    const binding = (id: number): number => id;
    const ir = {
      id: 0,
      name: "f",
      params: [binding(0), binding(1)],
      length: 2,
      locals: [],
      blocks: [
        {
          id: 0,
          instructions: [
            {
              op: "accum-prop-const-local",
              target: binding(0),
              key: "x",
              value: 2,
            },
            {
              op: "accum-prop-const-local-sub",
              target: binding(0),
              key: "x",
              value: 1,
            },
            {
              op: "accum-prop-const-local-mul",
              target: binding(0),
              key: "x",
              value: 3,
            },
            {
              op: "accum-prop-const-local-div",
              target: binding(0),
              key: "x",
              value: 2,
            },
            {
              op: "accum-prop-const-local-mod",
              target: binding(0),
              key: "x",
              value: 4,
            },
            {
              op: "accum-prop-local-local",
              target: binding(0),
              key: "y",
              source: binding(1),
            },
            {
              op: "accum-prop-local-local-sub",
              target: binding(0),
              key: "y",
              source: binding(1),
            },
            {
              op: "accum-prop-local-local-mul",
              target: binding(0),
              key: "y",
              source: binding(1),
            },
            {
              op: "accum-prop-local-local-div",
              target: binding(0),
              key: "y",
              source: binding(1),
            },
            {
              op: "accum-prop-local-local-mod",
              target: binding(0),
              key: "y",
              source: binding(1),
            },
            { op: "load-local", binding: binding(0) },
            { op: "get-property-const", key: "x" },
          ],
          terminator: { op: "return" },
        },
      ],
      entry: 0,
      sourceRange: { start: 0, end: 0 },
      async: false,
      strict: false,
      generator: false,
      prologueInstructionCount: 0,
    };
    const mod = compileRegisterIRs([ir as never]);
    validateRegModule(mod);
    const used = collectUsedRegOpcodes(mod);
    expect(used.has(ROP.ACCUM_PROP_CONST)).toBe(true);
    expect(used.has(ROP.ACCUM_PROP_LOCAL)).toBe(true);
    const obj = { x: 10, y: 3 };
    expect(executeRegModule(mod, 0, [obj, 4])).toBe(obj.x);
    expect(obj).toEqual({ x: 0.5, y: 3 });
  });

  it("支持数组与对象展开、剩余解构和 for...in", () => {
    const source = `function f(a, o) {
      const arr = [...a, 2];
      const obj = { ...o, y: 2 };
      const [p, ...q] = arr;
      const { y, ...z } = obj;
      return p + q.length + y + (z.x || 0);
    }`;
    expect(executeRegModule(compileReg(source), 0, [[1, 2], { x: 3 }])).toBe(8);

    const loop = `function f(o) {
      let s = 0;
      for (const k in o) s += o[k];
      return s;
    }`;
    expect(executeRegModule(compileReg(loop), 0, [{ a: 1, b: 2, c: 3 }])).toBe(
      6,
    );
  });

  it("支持对象方法、arguments、剩余参数与 switch", () => {
    const method = `function f(o) {
      const x = { y: o, m() { return this.y + 1; } };
      return x.m();
    }`;
    expect(executeRegModule(compileClosureReg(method), 0, [4])).toBe(5);

    const args = `function f() { return arguments.length + arguments[0]; }`;
    expect(executeRegModule(compileReg(args), 0, [4])).toBe(5);

    const rest = `function f(a, ...rest) { return a + rest.length; }`;
    expect(executeRegModule(compileReg(rest), 0, [1, 2, 3])).toBe(3);

    const sw = `function f(x) { switch (x) { case 1: return 2; default: return 3; } }`;
    const swMod = compileReg(sw);
    expect(executeRegModule(swMod, 0, [1])).toBe(2);
    expect(executeRegModule(swMod, 0, [9])).toBe(3);
  });

  it("arguments 对象映射简单形参，并区分严格模式与 this 绑定", () => {
    const mapped = `function f(a, b) {
      arguments[0] = 5;
      b = 6;
      var snapshot = Array.prototype.slice.call(arguments);
      return [a, arguments[1], arguments.length, snapshot, typeof arguments, Array.isArray(arguments)];
    }`;
    const mappedMod = compileClosureReg(mapped);
    expect(executeRegModule(mappedMod, 0, [1, 2])).toEqual(
      nativeFn(mapped)(1, 2),
    );

    const unmapped = `function f(a = 1) {
      a = 9;
      return [arguments[0], arguments.length, Object.keys(arguments)];
    }`;
    const unmappedMod = compileClosureReg(unmapped);
    expect(executeRegModule(unmappedMod, 0, [2])).toEqual(
      nativeFn(unmapped)(2),
    );

    const sloppyThis = `function f() { return [this === globalThis, typeof this]; }`;
    expect(executeRegModule(compileClosureReg(sloppyThis), 0)).toEqual(
      nativeFn(sloppyThis)(),
    );

    const strictThis = `function f() { "use strict"; return typeof this; }`;
    expect(executeRegModule(compileClosureReg(strictThis), 0)).toBe(
      "undefined",
    );
    expect(
      executeRegModule(compileClosureReg(strictThis), 0, [], { thisArg: 5 }),
    ).toBe("number");
    expect(
      executeRegModule(compileClosureReg(sloppyThis), 0, [], { thisArg: 5 }),
    ).toEqual(nativeFn(sloppyThis).call(5));
  });

  it("支持类构造、私有字段与继承方法", () => {
    const base = `function f(x) {
      class A {
        #v;
        constructor(v) { this.#v = v; }
        get() { return this.#v; }
      }
      return new A(x).get();
    }`;
    expect(executeRegModule(compileClosureReg(base), 0, [7])).toBe(7);

    const sup = `function f(x) {
      class A { m() { return x; } }
      class B extends A { m() { return super.m() + 1; } }
      return new B().m();
    }`;
    expect(executeRegModule(compileClosureReg(sup), 0, [4])).toBe(5);

    const derived = `function f(x) {
      class A { constructor(v) { this.v = v; } }
      class B extends A {
        constructor(v) { super(v); this.w = 1; }
      }
      const b = new B(x);
      return b.v + b.w;
    }`;
    expect(executeRegModule(compileClosureReg(derived), 0, [6])).toBe(7);
  });

  it("支持 for...of 的迭代器指令与异常关闭路径", () => {
    const source = `function f(arr) {
      let s = 0;
      for (const x of arr) s += x;
      return s;
    }`;
    const mod = compileReg(source);
    expect(executeRegModule(mod, 0, [[1, 2, 3, 4]])).toBe(10);
    expect(executeRegModule(mod, 0, [[]])).toBe(0);
  });

  it("支持 try/catch 异常表与异常值边界寄存器", () => {
    const source = `function f(x) {
      try { if (x) throw 7; return 1; } catch (e) { return e; }
    }`;
    const mod = compileReg(source);
    expect(executeRegModule(mod, 0, [0])).toBe(1);
    expect(executeRegModule(mod, 0, [1])).toBe(7);
  });

  it("支持 try/finally 正常路径与异常重抛", () => {
    const normal = `function f(x) {
      let r = 0;
      try { r = x; } finally { r += 1; }
      return r;
    }`;
    const normalMod = compileReg(normal);
    expect(executeRegModule(normalMod, 0, [5])).toBe(6);
    expect(executeRegModule(normalMod, 0, [10])).toBe(11);

    const rethrow = `function g(x) {
      try { throw x; } finally { x = 1; }
    }`;
    const rethrowMod = compileReg(rethrow);
    expect(() => executeRegModule(rethrowMod, 0, [9])).toThrow();
  });

  it("支持闭包捕获、上值读写与多函数模块", () => {
    const source = `function f(x) {
      let n = 0;
      const g = () => { n += x; return n; };
      return g() + g();
    }`;
    const mod = compileClosureReg(source);
    expect(executeRegModule(mod, 0, [2])).toBe(6);
    expect(executeRegModule(mod, 0, [3])).toBe(9);
  });

  it("支持生成器 yield / next 回传值与 for...of", () => {
    const source = `function f() {
      function* g() { yield 1; var x = yield 2; return x; }
      var it = g();
      var a = it.next();
      var b = it.next();
      var c = it.next(9);
      return [a.value, a.done, b.value, b.done, c.value, c.done];
    }`;
    expect(executeRegModule(compileClosureReg(source), 0)).toEqual([
      1,
      false,
      2,
      false,
      9,
      true,
    ]);

    const loop = `function f(n) {
      function* g(k) { for (var i = 0; i < k; i++) yield i; }
      var s = 0;
      for (var x of g(n)) s += x;
      return s;
    }`;
    const loopMod = compileClosureReg(loop);
    expect(executeRegModule(loopMod, 0, [5])).toBe(10);
    expect(executeRegModule(loopMod, 0, [5])).toBe(nativeFn(loop)(5));
  });

  it("支持 yield* 委托与返回值透传", () => {
    const source = `function f() {
      function* h() { yield 1; yield 2; return 5; }
      function* g() { var r = yield* h(); yield r; }
      return [...g()];
    }`;
    const mod = compileClosureReg(source);
    expect(executeRegModule(mod, 0)).toEqual([1, 2, 5]);
    expect(executeRegModule(mod, 0)).toEqual(nativeFn(source)());
  });

  it("生成器 return() 执行 finally、跳过 catch 并支持 finally 中 yield", () => {
    const skipCatch = `function f() {
      var log = [];
      function* g() {
        try {
          try { yield 1; } catch (e) { log.push("caught"); }
        } finally { log.push("fin"); }
      }
      var it = g();
      var a = it.next();
      var b = it.return(4);
      return [a.value, a.done, b.value, b.done, log];
    }`;
    const skipMod = compileClosureReg(skipCatch);
    expect(executeRegModule(skipMod, 0)).toEqual(nativeFn(skipCatch)());

    const finallyYield = `function f() {
      function* g() { try { yield 1; } finally { yield 2; } }
      var it = g();
      var a = it.next();
      var b = it.return(5);
      var c = it.next();
      return [a, b, c];
    }`;
    const finallyMod = compileClosureReg(finallyYield);
    expect(executeRegModule(finallyMod, 0)).toEqual(nativeFn(finallyYield)());

    const delegated = `function f() {
      var log = [];
      function* inner() {
        try { yield 1; log.push("end"); } finally { log.push("fin"); }
      }
      function* outer() { yield* inner(); log.push("after"); }
      var it = outer();
      var a = it.next();
      var b = it.return(7);
      return [a, b, log];
    }`;
    const delegatedMod = compileClosureReg(delegated);
    expect(executeRegModule(delegatedMod, 0)).toEqual(nativeFn(delegated)());

    const beforeStart = `function f() {
      var log = [];
      function* g() { log.push("body"); yield 1; }
      var it = g();
      var r = it.return(3);
      return [r, log, it.next()];
    }`;
    const beforeMod = compileClosureReg(beforeStart);
    expect(executeRegModule(beforeMod, 0)).toEqual(nativeFn(beforeStart)());
  });

  it("异步生成器 return() 执行 finally 并等待参数", async () => {
    const source = `async function f() {
      var log = [];
      async function* g() {
        try { log.push("a"); yield 1; log.push("b"); } finally { log.push("fin"); }
      }
      var it = g();
      var a = await it.next();
      var b = await it.return(Promise.resolve(5));
      return [a.value, b.value, b.done, log];
    }`;
    const mod = compileClosureReg(source);
    const result = await (executeRegModule(mod, 0) as Promise<unknown>);
    const native = await (
      new Function(`return (${source})`)() as () => Promise<unknown>
    )();
    expect(result).toEqual(native);
  });

  it("支持 async / await、嵌套异步函数与 try/catch", async () => {
    const source = `async function f(x) {
      async function g(v) { return v * 2; }
      var a = await g(x);
      try { await Promise.reject("e"); } catch (e) { return a + ":" + e; }
    }`;
    const mod = compileClosureReg(source);
    const result = await (executeRegModule(mod, 0, [3]) as Promise<unknown>);
    expect(result).toBe("6:e");
    const native = await (
      new Function(`return (${source})`)() as (
        ...a: unknown[]
      ) => Promise<unknown>
    )(3);
    expect(result).toBe(native);
  });

  it("支持 using 逆序释放与 await using 回退异步释放", async () => {
    const sync = `function f() {
      var log = [];
      {
        using a = { [Symbol.dispose]() { log.push("a"); } };
        using b = { [Symbol.dispose]() { log.push("b"); } };
      }
      return log;
    }`;
    expect(executeRegModule(compileClosureReg(sync), 0)).toEqual(["b", "a"]);
    expect(executeRegModule(compileClosureReg(sync), 0)).toEqual(
      nativeFn(sync)(),
    );

    const asyncSource = `async function f() {
      var log = [];
      {
        await using x = {
          [Symbol.asyncDispose]() { log.push("x"); return Promise.resolve(); }
        };
        log.push("body");
      }
      return log;
    }`;
    const asyncResult = await (executeRegModule(
      compileClosureReg(asyncSource),
      0,
    ) as Promise<unknown>);
    expect(asyncResult).toEqual(["body", "x"]);
    const nativeAsync = await (
      new Function(`return (${asyncSource})`)() as () => Promise<unknown>
    )();
    expect(asyncResult).toEqual(nativeAsync);
  });

  it("支持 import.meta 与宿主动态 import", async () => {
    const meta = `function f(x) { return import.meta.url + ":" + x; }`;
    const mod = compileClosureReg(meta);
    expect(executeRegModule(mod, 0, [1], { importMeta: { url: "u" } })).toBe(
      "u:1",
    );

    const dyn = `async function f(s) {
      try {
        const m = await import(s, { with: { type: "json" } });
        return m.v;
      } catch (e) {
        return e.message;
      }
    }`;
    const dynMod = compileClosureReg(dyn);
    let capturedSpec = "";
    let capturedOptions: unknown;
    await expect(
      executeRegModule(dynMod, 0, ["./x.js"], {
        importFn: (spec, options) => {
          capturedSpec = spec;
          capturedOptions = options;
          return Promise.resolve({ v: 42 });
        },
      }),
    ).resolves.toBe(42);
    expect(capturedSpec).toBe("./x.js");
    expect(capturedOptions).toEqual({ with: { type: "json" } });
  });

  it("支持全局代码桥接：var/let、隐式全局、typeof 与 delete", () => {
    const globals: Record<string, unknown> = {};
    const source = `function __bv_main() {
      var x = 1;
      let y = 2;
      implicit = 3;
      return [x, y, typeof missing, delete missing, typeof implicit];
    }`;
    const mod = compileGlobalReg(source);
    const result = executeRegModule(mod, 0, [], { globals });
    expect(result).toEqual([1, 2, "undefined", true, "number"]);
    expect(result).toEqual(new Function(`${source}\nreturn __bv_main();`)());
    expect(globals.x).toBe(1);
    expect(globals.implicit).toBe(3);
    expect(Object.getOwnPropertyDescriptor(globals, "x")?.configurable).toBe(
      false,
    );
  });

  it("FeedbackVector 记录调用点单态缓存命中与属性形态", () => {
    const fib = `function fib(n) {
      return n < 2 ? n : fib(n - 1) + fib(n - 2);
    }`;
    const mod = compileReg(fib);
    const feedback = createFeedbackVector();
    expect(executeRegModule(mod, 0, [8], { feedbackVector: feedback })).toBe(
      21,
    );
    const calls = feedback.callEntries();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((site) => site.lastKind === "vm")).toBe(true);
    expect(calls.some((site) => site.hits > 0)).toBe(true);

    const prop = `function f(o) { return o.x; }`;
    const propMod = compileReg(prop);
    const propFeedback = createFeedbackVector();
    executeRegModule(propMod, 0, [{ x: 1 }], {
      feedbackVector: propFeedback,
    });
    executeRegModule(propMod, 0, [{ x: 2 }], {
      feedbackVector: propFeedback,
    });
    const reads = propFeedback.propertyEntries();
    expect(reads).toHaveLength(1);
    expect(reads[0]!.reads).toBe(2);
    expect(reads[0]!.lastReceiverKind).toBe("object");
  });

  it("M4 属性 IC：安全命中、写入缓存与 getter / Proxy / 原型变化回退", () => {
    const core = `function f(external) {
      const o = { x: 1 };
      let observed = 0;
      for (let i = 0; i < 2; i++) observed += o.x;
      for (let i = 0; i < 2; i++) o.x = 2 + i;
      const c = o.x;
      const own = { k: 4 };
      const vals = [];
      for (let i = 0; i < 2; i++) {
        vals.push(own.k);
        if (i === 0) {
          delete own.k;
          Object.setPrototypeOf(own, { k: 8 });
        }
      }
      const proto = { inherited: 1 };
      const child = { __proto__: proto };
      const i1 = child.inherited;
      proto.inherited = 2;
      const i2 = child.inherited;
      external.k = 9;
      external.k = 10;
      return [observed, c, vals, i1, i2, external.k];
    }`;
    const mod = compileReg(core);
    const feedback = createFeedbackVector();
    const nativeExternal = { k: 1 };
    const vmExternal = { k: 1 };
    const native = nativeFn(core)(nativeExternal);
    const vm = executeRegModule(mod, 0, [vmExternal], {
      feedbackVector: feedback,
    });
    expect(vm).toEqual(native);
    expect(vmExternal).toEqual(nativeExternal);

    const stats = feedback.stats();
    expect(stats.propertyHits).toBeGreaterThan(0);
    expect(stats.propertyWrites).toBeGreaterThan(0);
    expect(stats.propertyWriteHits).toBeGreaterThan(0);
    const entries = feedback.propertyEntries();
    expect(
      entries.some((site) => site.hits > 0 && site.cache !== undefined),
    ).toBe(true);
    expect(
      entries.some(
        (site) => site.writeHits > 0 && site.writeCache !== undefined,
      ),
    ).toBe(true);
    feedback.clearCaches();
    expect(
      entries.every(
        (site) => site.cache === undefined && site.writeCache === undefined,
      ),
    ).toBe(true);

    const getterSource = `function f(log) {
      const getterObj = { get y() { log.push("get"); return log.length; } };
      const g1 = getterObj.y;
      const g2 = getterObj.y;
      return [g1, g2];
    }`;
    expectSameSync(getterSource, () => [[]]);

    const setterSource = `function f(log) {
      const setterObj = { set z(v) { log.push("set:" + v); } };
      setterObj.z = 5;
      return log.length;
    }`;
    expectSameSync(setterSource, () => [[]]);

    const proxySource = `function f() {
      const proxyLog = [];
      const p = new Proxy({ w: 1 }, {
        get(t, k) { proxyLog.push("get:" + k); return t[k] + 1; },
        set(t, k, v) { proxyLog.push("set:" + k + ":" + v); t[k] = v; return true; }
      });
      const p1 = p.w;
      const p2 = p.w;
      p.w = 7;
      const p3 = p.w;
      return [p1, p2, p3, proxyLog];
    }`;
    expectSameSync(proxySource);
  });

  it("M4 二进制类型反馈：数字快速路径、非数字回退与清除重置", () => {
    const source = `function f(log) {
      let n = 0;
      for (let i = 0; i < 4; i++) n += i * 2 - 1;
      let cmp = 0;
      for (let i = 0; i < 3; i++) if (i < 2) cmp++;
      const obj = { valueOf() { return 3; } };
      const mixed = "x" + 2;
      const big = 5n * 2n;
      const side = obj + 1;
      log.push(side);
      return [n, cmp, mixed, String(big), side];
    }`;
    const mod = compileClosureReg(source);
    const feedback = createFeedbackVector();
    const nativeLog: unknown[] = [];
    const vmLog: unknown[] = [];
    const nativeOutcome = captureSync(() => nativeFn(source)(nativeLog));
    const vmOutcome = captureSync(() =>
      executeRegModule(mod, 0, [vmLog], { feedbackVector: feedback }),
    );
    expect(vmOutcome).toEqual(nativeOutcome);
    expect(vmLog).toEqual(nativeLog);

    const stats = feedback.stats();
    expect(stats.binarySites).toBeGreaterThan(0);
    expect(stats.binaryHits).toBeGreaterThan(0);
    expect(stats.binaryMisses).toBeGreaterThan(0);
    const entries = feedback.binaryEntries();
    expect(
      entries.some(
        (site) =>
          site.hits > 0 &&
          site.state === "numeric" &&
          site.lastLeftKind === "number" &&
          site.lastRightKind === "number" &&
          site.lastResultKind === "number",
      ),
    ).toBe(true);
    expect(
      entries.some(
        (site) =>
          site.misses > 0 &&
          site.lastLeftKind === "string" &&
          site.lastRightKind === "number",
      ),
    ).toBe(true);
    expect(
      entries.some(
        (site) =>
          site.misses > 0 &&
          site.lastLeftKind === "bigint" &&
          site.lastRightKind === "bigint",
      ),
    ).toBe(true);
    expect(
      entries.some((site) => site.misses > 0 && site.lastLeftKind === "object"),
    ).toBe(true);
    expect(feedback.binarySiteCount).toBe(entries.length);

    const hitsBefore = stats.binaryHits;
    feedback.clearCaches();
    expect(entries.every((site) => site.state === "uninitialized")).toBe(true);
    expect(feedback.stats().binaryHits).toBe(hitsBefore);
    const vmLog2: unknown[] = [];
    expect(
      executeRegModule(mod, 0, [vmLog2], { feedbackVector: feedback }),
    ).toEqual(nativeFn(source)([]));
    expect(feedback.stats().binaryHits).toBeGreaterThan(hitsBefore);
    feedback.reset();
    expect(feedback.binarySiteCount).toBe(0);
    expect(feedback.stats().binarySites).toBe(0);
  });

  it("操作数 16 位化：单函数超过 255 个槽位与寄存器仍可编译、执行与容器往返", () => {
    const count = 270;
    const declarations = Array.from(
      { length: count },
      (_, i) => `let v${i} = ${i};`,
    ).join("\n");
    const sum = Array.from({ length: count }, (_, i) => `v${i}`).join(" + ");
    const source = `function f() {\n${declarations}\nreturn ${sum};\n}`;
    const mod = compileClosureReg(source);
    const fn = mod.functions[0]!;
    expect(fn.slotCount).toBeGreaterThan(255);
    expect(fn.registerCount).toBeGreaterThan(255);
    const expected = nativeFn(source)();
    expect(executeRegModule(mod, 0)).toBe(expected);
    const restored = decodeRegModuleBinary(encodeRegModuleBinary(mod));
    expect(restored.functions[0]!.registerCount).toBe(fn.registerCount);
    expect(restored.functions[0]!.slotCount).toBe(fn.slotCount);
    expect(executeRegModule(restored, 0)).toBe(expected);
  });

  it("对象字面量与类方法借用时 super 使用定义对象 home，且原型修改可见", () => {
    const literal = `function f(log) {
      const baseA = { x: 1 };
      const baseB = { x: 2 };
      const holder = {
        __proto__: baseA,
        m() { return super.x; },
        get g() { return super.x; },
        set s(v) { log.push("set:" + super.x + ":" + v); }
      };
      const borrowed = { __proto__: baseB };
      log.push(holder.m.call(borrowed));
      const getter = Object.getOwnPropertyDescriptor(holder, "g").get;
      log.push(getter.call(borrowed));
      const setter = Object.getOwnPropertyDescriptor(holder, "s").set;
      setter.call(borrowed, 7);
      log.push(borrowed.x);
      Object.setPrototypeOf(holder, { x: 5 });
      log.push(holder.m.call(borrowed));
      log.push(getter.call(borrowed));
      return [borrowed.x, log];
    }`;
    expectSameSync(literal, () => [[]]);

    const classSource = `function f(log) {
      class A {
        get() { return "A"; }
        static sm() { return "AS"; }
      }
      class B extends A {
        m() { return super.get(); }
        static st() { return super.sm(); }
      }
      const m = B.prototype.m;
      const st = B.st;
      log.push(m.call({}));
      log.push(st());
      Object.setPrototypeOf(B.prototype, { get() { return "P"; } });
      Object.setPrototypeOf(B, { sm() { return "BS"; } });
      log.push(m.call({}));
      log.push(st());
      return log;
    }`;
    expectSameSync(classSource, () => [[]]);
  });

  it("M4 调用缓存：品牌代次失效与动态 home 复用", () => {
    const feedback = createFeedbackVector();
    const target = () => 1;
    feedback.recordCallSite(0, 12, target, "host", 0);
    expect(feedback.lookupCallSite(0, 12, target, 0)).toBeDefined();
    expect(feedback.lookupCallSite(0, 12, target, 1)).toBeUndefined();
    feedback.recordCallSite(0, 12, target, "host", 1);
    const entries = feedback.callEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.state).toBe("monomorphic");
    expect(feedback.lookupCallSite(0, 12, target, 1)?.epoch).toBe(1);

    const source = `function f() {
      const holder = { __proto__: { base: 1 }, m() { return super.base; } };
      let sum = 0;
      for (let i = 0; i < 2; i++) {
        sum += holder.m();
        Object.setPrototypeOf(holder, { base: i + 5 });
      }
      return sum;
    }`;
    const mod = compileClosureReg(source);
    const callFeedback = createFeedbackVector();
    expect(executeRegModule(mod, 0, [], { feedbackVector: callFeedback })).toBe(
      nativeFn(source)(),
    );
    expect(callFeedback.callEntries().some((site) => site.hits > 0)).toBe(true);
  });

  it("宿主 new 类对象、Reflect.construct 与派生类构造", () => {
    const base = `function f() {
      return class C {
        constructor(v) { this.v = v; }
        get x() { return this.v + 1; }
      };
    }`;
    const C = executeRegModule(compileClosureReg(base), 0) as new (
      v: number,
    ) => { v: number; x: number };
    expect(typeof C).toBe("function");
    expect(new C(4).x).toBe(5);
    expect(Reflect.construct(C, [9]).x).toBe(10);
    expect(() => (C as unknown as (v: number) => unknown)(1)).toThrow(
      TypeError,
    );

    const derived = `function f() {
      class A { constructor(v) { this.v = v; } }
      return class B extends A {
        constructor(v) { super(v * 2); this.w = 1; }
      };
    }`;
    const B = executeRegModule(compileClosureReg(derived), 0) as new (
      v: number,
    ) => { v: number; w: number };
    const b = new B(3);
    expect([b.v, b.w, b instanceof B]).toEqual([6, 1, true]);
    class Sub extends B {}
    const sub = new Sub(5);
    expect([sub.v, sub.w, sub instanceof Sub]).toEqual([10, 1, true]);
  });

  it("反馈向量支持多态降级、构造反馈与模块级复用", () => {
    const source = `function f(g, x) { return g(x); }`;
    const mod = compileReg(source);
    const feedback = createFeedbackVector();
    const g1 = (x: unknown) => Number(x) + 1;
    const g2 = (x: unknown) => Number(x) + 2;
    const g3 = (x: unknown) => Number(x) + 3;
    const run = (g: (x: unknown) => number, x: number) =>
      executeRegModule(mod, 0, [g, x], { feedbackVector: feedback });

    expect(run(g1, 1)).toBe(2);
    expect(run(g1, 2)).toBe(3);
    const afterMono = feedback.stats();
    expect(afterMono.callStates.monomorphic).toBe(1);
    expect(afterMono.callHits).toBe(1);
    expect(feedback.callEntries()[0]!.entries).toHaveLength(1);

    expect(run(g2, 1)).toBe(3);
    expect(run(g2, 2)).toBe(4);
    expect(feedback.callEntries()[0]!.state).toBe("polymorphic");
    expect(feedback.callEntries()[0]!.entries).toHaveLength(2);
    expect(feedback.stats().callHits).toBe(2);

    expect(run(g3, 1)).toBe(4);
    expect(feedback.callEntries()[0]!.state).toBe("megamorphic");
    expect(feedback.callEntries()[0]!.entries).toHaveLength(0);
    const beforeClear = feedback.stats();
    expect(run(g1, 1)).toBe(2);
    expect(feedback.stats().callMisses).toBe(beforeClear.callMisses + 1);

    feedback.clearCaches();
    expect(feedback.stats().callHits).toBe(beforeClear.callHits);
    expect(feedback.callEntries()[0]!.state).toBe("uninitialized");
    expect(run(g1, 1)).toBe(2);

    const ctorMod = compileClsCtor();
    const ctorFeedback = createFeedbackVector();
    class A {
      v: number;
      constructor(v: number) {
        this.v = v;
      }
    }
    class B {
      v: number;
      constructor(v: number) {
        this.v = v * 2;
      }
    }
    const make = (Ctor: new (v: number) => { v: number }, v: number) =>
      executeRegModule(ctorMod, 0, [Ctor, v], {
        feedbackVector: ctorFeedback,
      }) as { v: number };
    expect(make(A, 3).v).toBe(3);
    expect(make(A, 4).v).toBe(4);
    expect(ctorFeedback.stats().constructStates.monomorphic).toBe(1);
    expect(ctorFeedback.stats().constructHits).toBe(1);
    expect(make(B, 3).v).toBe(6);
    expect(ctorFeedback.constructEntries()[0]!.state).toBe("polymorphic");

    const defaultMod = compileReg(`function f(o) { return o.x; }`);
    expect(executeRegModule(defaultMod, 0, [{ x: 1 }])).toBe(1);
    expect(executeRegModule(defaultMod, 0, [{ x: 2 }])).toBe(2);
    const shared = getModuleFeedbackVector(defaultMod);
    expect(shared.propertyEntries()[0]!.reads).toBe(2);
    expect(resetModuleFeedbackVector(defaultMod)).toBe(true);
    expect(getModuleFeedbackVector(defaultMod).propertySiteCount).toBe(0);
  });

  it("M5：指令宽度表校验模块，并统计实际使用的 Opcode 集合", () => {
    const source = `function f() {
      function* g() { yield* [1, 2]; }
      var s = 0;
      for (var x of g()) s += x;
      return s;
    }`;
    const mod = compileClosureReg(source);
    validateRegModule(mod);
    const used = collectUsedRegOpcodes(mod);
    expect(used.has(ROP.YIELD_DELEGATE)).toBe(true);
    expect(used.has(ROP.PROLOGUE_END)).toBe(true);
    expect(executeRegModule(mod, 0)).toBe(3);
    expect(() => decodeRegModule(serializeRegModule(mod))).not.toThrow();
  });

  it("toPropertyKey 对齐 @@toPrimitive / toString / valueOf", () => {
    const source = `function f() {
      var o1 = {};
      o1[{ toString() { return "a"; }, valueOf() { return "b"; } }] = 1;
      var o2 = {};
      o2[{ toString() { return "s"; }, valueOf() { return 7; } }] = 2;
      var o3 = {};
      o3[{ [Symbol.toPrimitive](hint) { return hint === "string" ? "p" : "q"; } }] = 3;
      var o4 = {};
      o4[{ valueOf() { return 5; } }] = 4;
      return [o1.a, o2["7"], o3.p, o4["5"]];
    }`;
    const mod = compileClosureReg(source);
    expect(executeRegModule(mod, 0)).toEqual(nativeFn(source)());
  });

  it("for-await 包装同步迭代器并等待值", async () => {
    const source = `async function f(arr) {
      var out = [];
      for await (const v of arr) out.push(v * 2);
      return out;
    }`;
    const mod = compileClosureReg(source);
    const result = await (executeRegModule(mod, 0, [
      [Promise.resolve(1), 2],
    ]) as Promise<unknown>);
    const native = await (
      new Function(`return (${source})`)() as (
        arr: unknown[],
      ) => Promise<unknown>
    )([Promise.resolve(1), 2]);
    expect(result).toEqual(native);
  });

  it("v18 容器校验魔数、版本、截断、尾部数据与 Opcode 子集", () => {
    const mod = compileReg(`function f() { return 1; }`);
    const bytes = encodeRegModuleBinary(mod);
    const badMagic = bytes.slice();
    badMagic[0] = 0;
    expect(() => decodeRegModuleBinary(badMagic)).toThrow(/magic/);
    const badVersion = bytes.slice();
    badVersion[4] = 99;
    expect(() => decodeRegModuleBinary(badVersion)).toThrow(/version/);
    expect(() => decodeRegModuleBinary(bytes.slice(0, -1))).toThrow(
      /truncated|trailing|unexpected/,
    );
    const trailing = new Uint8Array(bytes.length + 1);
    trailing.set(bytes);
    expect(() => decodeRegModuleBinary(trailing)).toThrow(/trailing/);

    const used = collectUsedRegOpcodes(mod);
    expect(() =>
      validateRegModule(
        mod,
        new Set([...used].filter((op) => op !== ROP.RETURN)),
      ),
    ).toThrow(new RegExp(`opcode\\(${ROP.RETURN}\\)`));
    expect(() => validateRegModule(mod, used)).not.toThrow();
  });

  it("v18 紧凑二进制容器往返并执行", () => {
    const source = `function f() {
      function* h() { yield 1; yield 2; return 5; }
      function* g() { var r = yield* h(); yield r; }
      return [...g()];
    }`;
    const mod = compileClosureReg(source);
    const bytes = encodeRegModuleBinary(mod);
    const restored = decodeRegModuleBinary(bytes);
    expect(restored.functions.some((fn) => (fn.flags & 4) !== 0)).toBe(true);
    expect(executeRegModule(restored, 0)).toEqual([1, 2, 5]);
  });

  it("1.1 生成器 prologue 同步执行参数初始化，函数体异常延迟到 next()", () => {
    const source = `function f() {
      var log = [];
      function* g(a = (log.push("a"), 1), b = (log.push("b"), (() => { throw new Error("param-boom"); })())) {
        log.push("body");
        yield a;
        yield b;
      }
      var callErr = null;
      try { g(); log.push("created"); } catch (e) { callErr = e.message; }
      function* h() { log.push("h-body"); yield 1; throw new Error("body-boom"); }
      var it = h();
      log.push("h-created");
      var r1 = it.next();
      var bodyErr = null;
      try { it.next(); } catch (e) { bodyErr = e.message; }
      return [callErr, log, r1, bodyErr];
    }`;
    expect(executeRegModule(compileClosureReg(source), 0)).toEqual(
      nativeFn(source)(),
    );
  });

  it("1.1 私有品牌按类求值隔离，静态私有成员严格校验", () => {
    const instanceSource = `function f() {
      const make = () => class {
        #x = 1;
        static #s = 2;
        getX() { return this.#x; }
        static readX(o) { return o.#x; }
        static getS() { return this.#s; }
        static setS(v) { this.#s = v; }
        static readS(o) { return o.#s; }
      };
      const A = make();
      const B = make();
      const a = new A();
      const flags = [];
      try { B.readX(a); flags.push("cross-instance-ok"); } catch (e) { flags.push(e instanceof TypeError); }
      try { B.readS(A); flags.push("cross-static-ok"); } catch (e) { flags.push(e instanceof TypeError); }
      try { B.readS(new A()); flags.push("static-instance-ok"); } catch (e) { flags.push(e instanceof TypeError); }
      A.setS(5);
      class D extends A {}
      try { D.setS(9); flags.push("inherit-set-ok"); } catch (e) { flags.push(e instanceof TypeError); }
      return [flags, A.readX(a), a.getX(), A.getS(), B.getS()];
    }`;
    const instanceMod = compileClosureReg(instanceSource);
    validateRegModule(instanceMod);
    const instanceResult = executeRegModule(instanceMod, 0);
    expect(instanceResult).toEqual(nativeFn(instanceSource)());
    expect(instanceResult).toEqual([[true, true, true, true], 1, 1, 5, 2]);

    const nestedSource = `function f() {
      class Outer {
        #inst = 7;
        static #st = 8;
        static makeInner() {
          return class Inner {
            static readInst(o) { return o.#inst; }
            static readStatic() { return Outer.#st; }
          };
        }
      }
      const Inner = Outer.makeInner();
      const outer = new Outer();
      let nestedErr = false;
      try { Inner.readInst({}); } catch (e) { nestedErr = e instanceof TypeError; }
      return [Inner.readInst(outer), Inner.readStatic(), nestedErr];
    }`;
    const nestedMod = compileClosureReg(nestedSource);
    validateRegModule(nestedMod);
    expect(executeRegModule(nestedMod, 0)).toEqual(nativeFn(nestedSource)());
  });

  it("1.1 Reflect.construct / new.target / super() 与宿主 new 类对齐", () => {
    const dSource = `function f() {
      function Base(a, b) { this.sum = a + b; this.nt = new.target; }
      class D extends Base {
        constructor(arr) { super(...arr); this.extra = 1; }
      }
      const d = new D([4, 5]);
      return [d.sum, d.extra, d.nt === D, d instanceof D, d instanceof Base];
    }`;
    expect(executeRegModule(compileClosureReg(dSource), 0)).toEqual(
      nativeFn(dSource)(),
    );

    const eSource = `function f() {
      function Base(a, b) { this.sum = a + b; this.nt = new.target; }
      class D {}
      class E extends Base {
        constructor(a, b) { super(a, b); }
      }
      const e = Reflect.construct(E, [2, 3], D);
      return [e.sum, e instanceof D, e instanceof E, e instanceof Base, e.nt === D];
    }`;
    expect(executeRegModule(compileClosureReg(eSource), 0)).toEqual(
      nativeFn(eSource)(),
    );

    const objSource = `function f() {
      class ObjBase { constructor() { return { z: 9 }; } }
      class ObjD extends ObjBase { constructor() { super(); this.w = 1; } }
      const od = new ObjD();
      return [od.z, od.w, od instanceof ObjD];
    }`;
    expect(executeRegModule(compileClosureReg(objSource), 0)).toEqual(
      nativeFn(objSource)(),
    );

    const base = `function f() {
      return class C {
        constructor(v) { this.v = v; this.nt = new.target; }
        get x() { return this.v + 1; }
      };
    }`;
    const C = executeRegModule(compileClosureReg(base), 0) as new (
      v: number,
    ) => { v: number; nt: unknown; x: number };
    class Other {}
    const made = Reflect.construct(C, [4], Other) as {
      v: number;
      nt: unknown;
      x: number;
    };
    expect(made.nt).toBe(Other);
    expect(made.v).toBe(4);
    expect(Object.getPrototypeOf(made)).toBe(Other.prototype);
    expect(made instanceof Other).toBe(true);
    expect(made instanceof C).toBe(false);
    expect(new C(4).x).toBe(5);
    const Arrow = (() => {}) as unknown as typeof Other;
    expect(() => Reflect.construct(C, [1], Arrow)).toThrow(TypeError);
  });

  it("1.1 静态私有赋值校验时机与私有 in 运算符", () => {
    const source = `function f() {
      const log = [];
      const make = () => class {
        #x = 1;
        static #s = 2;
        static assign(o) { o.#s = (log.push("rhs"), 2); }
        hasX(o) { return #x in o; }
        static hasS(o) { return #s in o; }
      };
      const A = make();
      const B = make();
      const a = new A();
      const b = new B();
      const crossIn = b.hasX(a);
      let assignErr = null;
      try { A.assign({}); } catch (e) { assignErr = e instanceof TypeError; }
      return [log, crossIn, assignErr, a.hasX(a), b.hasX(b), A.hasS(A), A.hasS(new A()), B.hasS(B)];
    }`;
    expect(executeRegModule(compileClosureReg(source), 0)).toEqual(
      nativeFn(source)(),
    );
  });

  it("1.1 数组 / 字符串迭代器快速路径保持原生语义", () => {
    const loop = `function f(a, s) {
      const out = [];
      for (const x of a) {
        out.push(x);
        if (out.length === 1) a.push(9);
      }
      const chars = [];
      for (const ch of s) chars.push(ch);
      const [p, ...rest] = a;
      return [out, chars, p, rest, [...s]];
    }`;
    const makeArgs = (): unknown[] => [[1, 2], "a\u{1f600}b"];
    const loopMod = compileClosureReg(loop);
    expect(executeRegModule(loopMod, 0, makeArgs())).toEqual(
      nativeFn(loop)(...makeArgs()),
    );

    const custom = `function f(a) {
      const orig = Array.prototype[Symbol.iterator];
      const out = [];
      Array.prototype[Symbol.iterator] = function* () { yield 42; };
      try {
        for (const x of a) out.push(x);
        out.push(...[...a]);
      } finally {
        Array.prototype[Symbol.iterator] = orig;
      }
      return out;
    }`;
    expect(executeRegModule(compileClosureReg(custom), 0, [[1, 2]])).toEqual([
      42, 42,
    ]);
    expect(() =>
      executeRegModule(compileClosureReg(custom), 0, [[1, 2]]),
    ).not.toThrow();
  });

  it("1.1 using 主体异常与释放异常折叠为 SuppressedError 链", () => {
    const source = `function f() {
      function top() {
        using a = { [Symbol.dispose]() { throw new Error("top-dispose"); } };
        throw new Error("top-body");
      }
      const out = [];
      try {
        using a = { [Symbol.dispose]() { throw new Error("b"); } };
        using b = { [Symbol.dispose]() { throw new Error("c"); } };
        throw new Error("d");
      } catch (e) {
        out.push(e.constructor.name, e.error.message, e.suppressed.error.message, e.suppressed.suppressed.message);
      }
      try { top(); } catch (e) {
        out.push(e.constructor.name, e.error.message, e.suppressed.message);
      }
      return out;
    }`;
    const mod = compileClosureReg(source);
    expect(executeRegModule(mod, 0)).toEqual(nativeFn(source)());
  });

  it("1.1 using 与 return / break / continue 的释放异常传播", () => {
    const source = `function f() {
      function ret() {
        using a = { [Symbol.dispose]() { throw new Error("ret-dispose"); } };
        return 1;
      }
      function brk() {
        for (let i = 0; i < 2; i++) {
          using a = { [Symbol.dispose]() { throw new Error("brk-dispose"); } };
          break;
        }
        return 2;
      }
      function cont() {
        let n = 0;
        for (let i = 0; i < 2; i++) {
          using a = { [Symbol.dispose]() { n++; throw new Error("cont-dispose" + i); } };
          continue;
        }
        return n;
      }
      const out = [];
      for (const fn of [ret, brk, cont]) {
        try { out.push(fn()); } catch (e) {
          out.push([e.constructor.name, e.message, e.error === undefined, e.suppressed === undefined]);
        }
      }
      return out;
    }`;
    expect(executeRegModule(compileClosureReg(source), 0)).toEqual(
      nativeFn(source)(),
    );
  });

  it("1.1 using 循环每次迭代释放及 await using 异步释放拒绝折叠", async () => {
    const loopSource = `function f() {
      const log = [];
      const make = (n) => ({ [Symbol.dispose]() { log.push(n); } });
      for (let i = 0; i < 2; i++) {
        using r = make("loop" + i);
        if (i === 0) continue;
      }
      for (using x of [make("a"), make("b")]) {
        log.push("body");
        break;
      }
      return log;
    }`;
    expect(executeRegModule(compileClosureReg(loopSource), 0)).toEqual(
      nativeFn(loopSource)(),
    );

    const asyncSource = `async function f() {
      try {
        await using a = {
          [Symbol.asyncDispose]() { return Promise.reject(new Error("async-dispose")); }
        };
        throw new Error("async-body");
      } catch (e) {
        return [e.constructor.name, e.error.message, e.suppressed.message];
      }
    }`;
    const got = await (executeRegModule(
      compileClosureReg(asyncSource),
      0,
    ) as Promise<unknown>);
    const native = await (
      new Function(`return (${asyncSource})`)() as () => Promise<unknown>
    )();
    expect(got).toEqual(native);
  });

  it("1.1 await using 对 null 仍执行一次 Await，生成器 return 释放异常不对 SuppressedError 包裹", async () => {
    const nullSource = `async function f() {
      const log = [];
      async function g() { await using x = null; log.push("after"); }
      const p = g();
      log.push("sync");
      await Promise.resolve();
      log.push("tick1");
      await p;
      log.push("done");
      return log;
    }`;
    const got = await (executeRegModule(
      compileClosureReg(nullSource),
      0,
    ) as Promise<unknown>);
    const native = await (
      new Function(`return (${nullSource})`)() as () => Promise<unknown>
    )();
    expect(got).toEqual(native);

    const genSource = `function f() {
      function* g() {
        using a = { [Symbol.dispose]() { throw new Error("gen-dispose"); } };
        try { yield 1; } finally { try { yield 2; } catch (e) { /* ok */ } }
      }
      const it = g();
      it.next();
      try {
        return ["ret", it.return(5)];
      } catch (e) {
        return ["threw", e.constructor.name, e.message, e.suppressed === undefined];
      }
    }`;
    expect(executeRegModule(compileClosureReg(genSource), 0)).toEqual(
      nativeFn(genSource)(),
    );
  });

  it("1.1 全局词法环境跨执行器共享并检查重声明", () => {
    const globals: Record<string, unknown> = { hostVal: 10 };
    const modA = compileGlobalReg(
      `function __bv_main() { let shared = 1; var gv = 2; return [shared, gv, hostVal]; }`,
    );
    const modB = compileGlobalReg(
      `function __bv_main() { shared = shared + 5; gv = gv + 1; implicit2 = 7; return [shared, gv, typeof missing, hostVal]; }`,
    );
    const modC = compileGlobalReg(
      `function __bv_main() { return [shared, typeof missing]; }`,
    );
    expect(executeRegModule(modA, 0, [], { globals })).toEqual([1, 2, 10]);
    expect(executeRegModule(modB, 0, [], { globals })).toEqual([
      6,
      3,
      "undefined",
      10,
    ]);
    expect(executeRegModule(modC, 0, [], { globals })).toEqual([
      6,
      "undefined",
    ]);
    expect(globals.implicit2).toBe(7);
    expect(globals.gv).toBe(3);
    expect(() => executeRegModule(modA, 0, [], { globals })).toThrow(
      SyntaxError,
    );
    const modVar = compileGlobalReg(
      `function __bv_main() { var shared = 1; return shared; }`,
    );
    expect(() => executeRegModule(modVar, 0, [], { globals })).toThrow(
      SyntaxError,
    );
    const sharedGlobals: Record<string, unknown> = {};
    const first = compileGlobalReg(
      `function __bv_main() { let only = 1; return only; }`,
    );
    expect(executeRegModule(first, 0, [], { globals: sharedGlobals })).toBe(1);
    expect(() =>
      executeRegModule(first, 0, [], { globals: sharedGlobals }),
    ).toThrow(SyntaxError);
  });

  it("1.1 refresh-binding 在嵌套闭包与 for-of/in 中每轮捕获独立绑定", () => {
    const source = `function f(arr) {
      var fns = [];
      for (let i = 0; i < 3; i++) {
        let j = i * 10;
        fns.push(() => () => i + j);
      }
      var out = [];
      for (let k = 0; k < fns.length; k++) out.push(fns[k]()());
      var ofFns = [];
      for (const x of arr) ofFns.push(() => x + 1);
      var inFns = [];
      for (const key in { a: 1, b: 2 }) inFns.push(() => key);
      var counters = [];
      for (let n = 0; n < 2; n++) counters.push(() => ++n);
      return [
        out,
        ofFns.map((fn) => fn()),
        inFns.map((fn) => fn()),
        counters[0](), counters[0](), counters[1](),
      ];
    }`;
    const args = [[3, 4]];
    expect(executeRegModule(compileClosureReg(source), 0, args)).toEqual(
      nativeFn(source)(...args),
    );
  });

  it("1.1 validateRegModule 校验新指令的常量索引与函数索引", () => {
    const make = (code: number[]) => ({
      constants: [],
      functions: [
        {
          paramCount: 0,
          registerCount: 1,
          slotCount: 0,
          code: Uint8Array.from(code),
          flags: 0,
        },
      ],
    });
    expect(() =>
      validateRegModule(make([ROP.MAKE_ACCESSOR, 0, 0, 5, 0, 0, 0]) as never),
    ).toThrow(/function index/);
    expect(() =>
      validateRegModule(make([ROP.LOAD_TEMPLATE_CACHE, 0, 0, 1, 0]) as never),
    ).toThrow(/template site|constant/);
    expect(() =>
      validateRegModule(make([ROP.STORE_TEMPLATE_CACHE, 0, 0, 1, 0]) as never),
    ).toThrow(/template site|constant/);
  });

  it("1.2 默认参数与解构报错时机差分", () => {
    const defaults = `function f(log, a = (log.push("a"), 1), b = (log.push("b"), a + 2)) {
      return [a, b, log];
    }`;
    expectSameSync(defaults, () => [[]]);

    const paramTdz = `function f(log) {
      function g(a = (log.push("a"), b), b = (log.push("b"), 2)) { return a; }
      function h({ x } = (log.push("def"), null)) { log.push("body"); return x; }
      const out = [];
      try { g(); } catch (e) { out.push(e.name); }
      try { h(); } catch (e) { out.push(e.name); }
      return [log, out];
    }`;
    expectSameSync(paramTdz, () => [[]]);

    const destructureIter = `function f(log) {
      const iterable = {
        [Symbol.iterator]() {
          let i = 0;
          log.push("iter");
          return {
            next() {
              log.push("next" + i);
              if (i++ < 1) return { value: 10, done: false };
              throw new Error("next-boom");
            },
            return() { log.push("ret"); return { done: true }; }
          };
        }
      };
      const out = [];
      try { const [x, y] = iterable; out.push(x, y); }
      catch (e) { out.push(e.message); }
      return [log, out];
    }`;
    expectSameSync(destructureIter, () => [[]]);

    const destructureGetter = `function f(log) {
      const obj = {
        get a() { log.push("get-a"); throw new Error("getter-boom"); }
      };
      const out = [];
      try { const { a, b } = obj; out.push(a, b); }
      catch (e) { out.push(e.message); }
      return [log, out];
    }`;
    expectSameSync(destructureGetter, () => [[]]);

    const destructureNull = `function f() {
      const out = [];
      try { const { c } = null; out.push(c); }
      catch (e) { out.push(e.name); }
      let first;
      try { [first] = undefined; out.push(first); }
      catch (e) { out.push(e.name); }
      return out;
    }`;
    expectSameSync(destructureNull);
  });

  it("1.2 嵌套闭包共享上值与异常传递差分", () => {
    const source = `function f(n) {
      const log = [];
      function outer(a) {
        let x = a;
        return function middle(b) {
          x += b;
          log.push("m:" + x);
          return function inner(c) {
            x += c;
            log.push("i:" + x);
            if (c < 0) throw new RangeError("neg:" + x);
            return x;
          };
        };
      }
      const m = outer(n);
      const i1 = m(2);
      const i2 = m(3);
      const r1 = i1(4);
      const r2 = i2(5);
      let err = "none";
      try { i1(-10); } catch (e) { err = [e.name, e.message]; }
      return [r1, r2, err, log];
    }`;
    expectSameSync(source, () => [1]);
  });

  it("1.2 try/finally 完成值覆盖与异常传播差分", () => {
    const source = `function f() {
      function overrideThrow() {
        try { throw new Error("body"); } finally { return 7; }
      }
      function overrideReturn() {
        try { return 1; } finally { return 2; }
      }
      function throwFinally() {
        try { throw new Error("a"); } finally { throw new TypeError("b"); }
      }
      function loops() {
        const log = [];
        for (let i = 0; i < 3; i++) {
          try {
            if (i === 1) continue;
            if (i === 2) break;
            log.push("body" + i);
          } finally {
            log.push("fin" + i);
          }
        }
        return log;
      }
      function finallyBreak() {
        const log = [];
        for (let i = 0; i < 2; i++) {
          try { log.push("t" + i); throw new Error("x" + i); }
          finally { log.push("f" + i); if (i === 0) break; }
        }
        return log;
      }
      function nested() {
        const log = [];
        try {
          try { return log.push("in"); }
          finally { log.push("inner"); }
        } finally {
          log.push("outer");
          log.push(log.slice());
        }
      }
      const out = [];
      for (const fn of [overrideThrow, overrideReturn, throwFinally, loops, finallyBreak, nested]) {
        try { out.push(fn()); }
        catch (e) { out.push([e.name, e.message]); }
      }
      return out;
    }`;
    expectSameSync(source);
  });

  it("1.2 生成器 throw/return 驱动与副作用差分", () => {
    const source = `function f() {
      const log = [];
      function* g() {
        try {
          log.push("start");
          const v = yield 1;
          log.push("got:" + v);
          yield 2;
        } catch (e) {
          log.push("caught:" + e.message);
          yield 3;
        } finally {
          log.push("fin");
        }
        return 9;
      }
      const it = g();
      const out = [];
      out.push(it.next());
      out.push(it.next(10));
      out.push(it.throw(new Error("boom")));
      out.push(it.next());

      function* h() { try { yield 1; } finally { log.push("h-fin"); } }
      const a = h();
      const rBefore = a.return(7);
      let throwAfter = null;
      try { a.throw(new Error("late")); } catch (e) { throwAfter = e.message; }
      const b = h();
      b.next();
      const rAfter = b.return(5);
      const c = h();
      c.next();
      let throwIn = null;
      try { c.throw(new Error("in")); } catch (e) { throwIn = e.message; }

      function* k() {
        try { yield 1; } catch (e) { return "caught:" + e.message; }
      }
      const kt = k();
      kt.next();
      const rCatch = kt.throw(new Error("z"));
      return [out, rBefore, throwAfter, rAfter, throwIn, rCatch, log];
    }`;
    expectSameSync(source);
  });

  it("1.2 async reject 捕获、finally 覆盖与微任务副作用差分", async () => {
    const source = `async function f(log) {
      log.push("sync");
      async function fail() { log.push("fail-start"); await null; throw new Error("rej"); }
      const out = [];
      try { await fail(); } catch (e) { out.push("caught:" + e.message); }
      finally { log.push("fin1"); }
      async function ret() {
        try { await fail(); } finally { log.push("fin2"); return 5; }
      }
      out.push(await ret());
      async function over() {
        try { await fail(); } finally { throw new TypeError("fin-throw"); }
      }
      try { await over(); } catch (e) { out.push(e.name + ":" + e.message); }
      out.push(log);
      return out;
    }`;
    await expectSameAsync(source, () => [[]]);

    const uncaught = `async function f(log) {
      log.push("sync");
      await null;
      log.push("after");
      throw new RangeError("async-boom");
    }`;
    await expectSameAsync(uncaught, () => [[]]);
  });

  it("1.2 using 多资源逆序释放与异步释放异常链差分", async () => {
    const sync = `function f(log) {
      function inner() {
        using a = { [Symbol.dispose]() { log.push("d-a"); } };
        using b = { [Symbol.dispose]() { log.push("d-b"); throw new Error("b-err"); } };
        using c = { [Symbol.dispose]() { log.push("d-c"); throw new TypeError("c-err"); } };
        throw new Error("body");
      }
      try { inner(); return [log, "no-throw"]; }
      catch (e) {
        const chain = [];
        let cur = e;
        while (cur) {
          chain.push([cur.name, cur.error ? cur.error.message : cur.message, cur.suppressed ? cur.suppressed.message : "-"]);
          cur = cur.suppressed;
        }
        return [log, chain];
      }
    }`;
    expectSameSync(sync, () => [[]]);

    const asyncSource = `async function f(log) {
      try {
        await using a = { [Symbol.asyncDispose]() { log.push("a"); return Promise.resolve(); } };
        await using b = { [Symbol.asyncDispose]() { log.push("b"); return Promise.reject(new Error("b-rej")); } };
        await using c = { [Symbol.dispose]() { log.push("c"); } };
        log.push("body");
        throw new Error("body-err");
      } catch (e) {
        return [log, e.name, e.error.message, e.suppressed.message];
      }
    }`;
    await expectSameAsync(asyncSource, () => [[]]);
  });

  it("1.2 访问器与 super 读写副作用及异常差分", () => {
    const baseAccessor = `function f() {
      const log = [];
      class Base {
        #v = 1;
        get val() { log.push("base-get"); return this.#v; }
        set val(x) { log.push("base-set:" + x); this.#v = x * 2; }
      }
      const b = new Base();
      const values = [b.val];
      b.val = 3;
      values.push(b.val);
      return [values, log];
    }`;
    expectSameSync(baseAccessor);

    const superGetter = `function f() {
      const log = [];
      class Base {
        get val() { log.push("base-get"); return this._v; }
      }
      class Derived extends Base {
        get val() { log.push("derived-get"); return super.val + 10; }
      }
      const d = new Derived();
      d._v = 2;
      return [d.val, log];
    }`;
    expectSameSync(superGetter);

    const superSetter = `function f() {
      const log = [];
      class Base {
        set val(x) { log.push("base-set:" + x); this._v = x * 2; }
      }
      class Derived extends Base {
        set val(x) { log.push("derived-set:" + x); super.val = x + 1; }
      }
      const d = new Derived();
      d.val = 3;
      return [d._v, log];
    }`;
    expectSameSync(superSetter);

    const superGetThrow = `function f(log) {
      class Base {
        get boom() { log.push("get-boom"); throw new RangeError("get-fail"); }
      }
      class Derived extends Base {
        readBoom() { return super.boom; }
      }
      return new Derived().readBoom();
    }`;
    expectSameSync(superGetThrow, () => [[]]);

    const superSetThrow = `function f(log) {
      class Base {
        set boom(v) { log.push("set-boom:" + v); throw new TypeError("set-fail"); }
      }
      class Derived extends Base {
        writeBoom(v) { super.boom = v; return "no-throw"; }
      }
      return new Derived().writeBoom(4);
    }`;
    expectSameSync(superSetThrow, () => [[]]);

    const keyedGet = `function f() {
      const log = [];
      class Base {
        get val() { log.push("base-get"); return 2; }
      }
      const keyLog = [];
      const key = (name) => { keyLog.push(name); return name === "x" ? "val" : "other"; };
      class Keyed extends Base {
        get() { log.push("keyed-get"); return super[key("x")]; }
      }
      return [new Keyed().get(), keyLog, log];
    }`;
    expectSameSync(keyedGet);

    const keyedSet = `function f() {
      const log = [];
      const keyLog = [];
      function make() {
        const key = (name) => { keyLog.push(name); return name === "x" ? "val" : "other"; };
        class Base {
          set val(x) { log.push("base-set:" + x); this._v = x * 2; }
        }
        class Keyed extends Base {
          set(v) { log.push("keyed-set"); super[key("x")] = v; }
        }
        return new Keyed();
      }
      const kd = make();
      kd.set(5);
      return [kd._v, keyLog, log];
    }`;
    expectSameSync(keyedSet);

    const objectSuperGet = `function f(log) {
      function read() {
        const proto = {
          get p() { log.push("proto-get"); return this.tag || 2; }
        };
        const obj = {
          __proto__: proto,
          tag: "o",
          get q() { return super.p; }
        };
        return obj.q;
      }
      return [read(), log];
    }`;
    expectSameSync(objectSuperGet, () => [[]]);

    const objectSuperSet = `function f() {
      const log = [];
      const proto = {
        set p(v) { log.push("proto-set:" + v); this.saved = v; }
      };
      const obj = {
        __proto__: proto,
        set q(v) { super.p = v; }
      };
      obj.q = 6;
      return [obj.saved, log];
    }`;
    expectSameSync(objectSuperSet);

    const computedAccessor = `function f() {
      let keyCount = 0;
      const computedKey = { toString() { keyCount++; return "z"; } };
      const accObj = { get [computedKey]() { return keyCount; } };
      return [accObj.z, keyCount];
    }`;
    expectSameSync(computedAccessor);
  });

  it("1.2 静态私有成员初始化时序与品牌拒绝差分", () => {
    const init = `function f() {
      const log = [];
      class C {
        static #a = 1;
        static #b = this.#a + (log.push("b"), 1);
        static read() { return this.#b; }
        static setThis(v) { this.#b = v; }
      }
      const out = [C.read()];
      C.setThis(5);
      out.push(C.read());
      return [out, log];
    }`;
    expectSameSync(init);

    const accessor = `function f() {
      class C {
        static #b = 1;
        static get #acc() { return this.#b; }
        static set #acc(v) { this.#b = v; }
        static read() { return C.#acc; }
        static write(v) { C.#acc = v; }
      }
      const out = [C.read()];
      C.write(4);
      out.push(C.read());
      return out;
    }`;
    expectSameSync(accessor);

    const inherit = `function f() {
      class C {
        static #b = 1;
        static setThis(v) { this.#b = v; }
      }
      class D extends C {}
      let own = "ok";
      try { C.setThis(5); } catch (e) { own = e.name; }
      let sub = "ok";
      try { D.setThis(9); } catch (e) { sub = e.name; }
      return [own, sub];
    }`;
    expectSameSync(inherit);

    const brand = `function f() {
      class C {
        static #b = 2;
        static readOther(o) { return o.#b; }
        static writeOther(o, v) { o.#b = v; }
      }
      const flags = [];
      try { C.readOther(new Proxy(C, {})); flags.push("proxy-ok"); } catch (e) { flags.push(e.name); }
      try { C.writeOther({}, 1); flags.push("obj-ok"); } catch (e) { flags.push(e.name); }
      return [flags, C.readOther(C)];
    }`;
    expectSameSync(brand);
  });

  it("私有异步生成器方法保留显式构造器并返回 { value, done }", async () => {
    const source = `async function f() {
      const log = [];
      class C {
        async * #m() { return 42; }
        constructor() {
          log.push("ctor");
          this.ctorNext = this.#m().next();
          log.push(typeof this.#m);
        }
        get method() { return this.#m; }
      }
      const c = new C();
      const ctorResult = await c.ctorNext;
      const callResult = await c.method()().next();
      return [
        log,
        ctorResult.value,
        ctorResult.done,
        callResult.value,
        callResult.done,
        c.method() === c.method(),
      ];
    }`;
    await expectSameAsync(source);
  });

  it("for await 异步迭代器的 await tick 时序正确", async () => {
    const source = `function f() {
      var actual = [];
      function toAsyncIterator(iterable) {
        return {
          [Symbol.asyncIterator]() {
            return iterable[Symbol.iterator]();
          }
        };
      }
      async function run() {
        var p = Promise.resolve(0);
        actual.push("pre");
        for await (var x of toAsyncIterator([p])) {
          actual.push("loop");
        }
        actual.push("post");
      }
      var done = new Promise(function(resolve) {
        Promise.resolve(0)
          .then(function() { actual.push("tick 1"); })
          .then(function() { actual.push("tick 2"); })
          .then(function() { resolve(actual.slice()); });
      });
      run();
      return done;
    }`;
    const result = await executeRegModule(compileClosureReg(source), 0);
    expect(result).toEqual(["pre", "tick 1", "loop", "tick 2", "post"]);
  });

  it("for await 同步迭代器回退的 await tick 时序正确", async () => {
    const source = `function f() {
      var actual = [];
      async function run() {
        var p = Promise.resolve(0);
        actual.push("pre");
        for await (var x of [p]) {
          actual.push("loop");
        }
        actual.push("post");
      }
      var done = new Promise(function(resolve) {
        Promise.resolve(0)
          .then(function() { actual.push("tick 1"); })
          .then(function() { actual.push("tick 2"); })
          .then(function() { actual.push("tick 3"); })
          .then(function() { actual.push("tick 4"); })
          .then(function() { resolve(actual.slice()); });
      });
      run();
      return done;
    }`;
    const result = await executeRegModule(compileClosureReg(source), 0);
    expect(result).toEqual([
      "pre",
      "tick 1",
      "tick 2",
      "loop",
      "tick 3",
      "tick 4",
      "post",
    ]);
  });

  it("Function 子类构造生成函数实例，直接动态调用仍拒绝", () => {
    const derived = `function f() {
      class Fn extends Function {}
      const fn = new Fn("a", "b", "return a + b");
      return [fn instanceof Fn, fn instanceof Function, fn.length, fn.name, fn(20, 22)];
    }`;
    expect(executeRegModule(compileClosureReg(derived), 0)).toEqual([
      true,
      true,
      2,
      "anonymous",
      42,
    ]);

    const explicitSuper = `function f() {
      class Fn extends Function {
        constructor(...args) { super(...args); }
      }
      const fn = new Fn("return 7");
      return fn();
    }`;
    expect(executeRegModule(compileClosureReg(explicitSuper), 0)).toBe(7);

    const dynamicNew = `function f() {
      const F = globalThis["Func" + "tion"];
      return new F("return 1")();
    }`;
    expect(() => executeRegModule(compileClosureReg(dynamicNew), 0)).toThrow(
      /Function constructor is not supported/,
    );

    const dynamicCall = `function f() {
      const F = globalThis["Func" + "tion"];
      return F("return 1")();
    }`;
    expect(() => executeRegModule(compileClosureReg(dynamicCall), 0)).toThrow(
      /Function constructor is not supported/,
    );
  });

  it("return-override 实例能解析私有方法与访问器", () => {
    const source = `function f() {
      class TrojanBase {
        constructor(obj) { return obj; }
      }
      class C extends TrojanBase {
        #m() { return 40; }
        get #g() { return 2; }
        constructor(obj) { super(obj); }
        static read(obj) { return obj.#m() + obj.#g; }
      }
      const extensible = new C({});
      const flags = [];
      try { C.read({}); flags.push("plain-ok"); } catch (e) { flags.push(e.name); }
      return [C.read(extensible), flags];
    }`;
    expectSameSync(source);
  });

  it("TDZ 读取抛 ReferenceError，const 重赋值抛 TypeError", () => {
    const tdz = `function t() { return x; let x = 1; }`;
    expect(() => executeRegModule(compileReg(tdz), 0)).toThrow(ReferenceError);

    const constWrite = `function c() { const x = 1; x = 2; return x; }`;
    expect(() => executeRegModule(compileReg(constWrite), 0)).toThrow(
      TypeError,
    );
  });
});
