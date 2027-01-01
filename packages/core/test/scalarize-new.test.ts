/**
 * 构造器内联与非逃逸 `new` 标量替换。
 *
 * 覆盖：
 * - 计数循环内 `new` 实例只被字段读取 / 可内联方法消费时，构造点被展开为字段
 *   临时槽（基类、派生类 super、循环携带绑定、多构造点）；
 * - 构造器表达式、外部变量（load-up）、字段间读取、调用 / 抛错顺序与原生一致；
 * - 逃逸 / 不可证明场景（返回实例、存入数组、instanceof / 原型读取、不可内联
 *   方法、私有字段、访问器、构造后写字段、原型污染）保持原 IR 且语义一致；
 * - 常量池扰动 / 序列化往返与 Cell 帧（闭包捕获）语义。
 */
import { describe, expect, it } from "vitest";

import { compile, decode, serialize, validateModule } from "@byteveil/core";
import { executeFunction, permuteConstantPool } from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

function rootOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  const ops: string[] = [];
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) ops.push(instruction.op);
  }
  return ops;
}

function expectScalarized(source: string, name = "f"): void {
  const ops = rootOps(source, name);
  expect(ops).not.toContain("construct");
}

function expectFallback(source: string, name = "f"): void {
  expect(rootOps(source, name)).toContain("construct");
}

/** 分别用原生函数与 VM 执行并比较返回值与日志。 */
function compareWithLogs(
  source: string,
  name: string,
  makeArgs: (log: string[]) => unknown[],
): void {
  const nativeLog: string[] = [];
  const nativeFn = new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
  const nativeResult = nativeFn(...makeArgs(nativeLog));
  const vmLog: string[] = [];
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const vmResult = executeFunction(module, 0, { args: makeArgs(vmLog) });
  expect(vmResult).toEqual(nativeResult);
  expect(vmLog).toEqual(nativeLog);
}

function roundTrip(source: string, name = "f", args: unknown[] = []): unknown {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const permuted = permuteConstantPool(module, 23);
  const decoded = decode(serialize(permuted));
  validateModule(decoded);
  predecodeModule(decoded);
  return executeFunction(decoded, 0, { args });
}

const classBasic = `function classBasic(n) {
  class Point {
    constructor(x, y) {
      this.x = x;
      this.y = y;
    }
    add(other) {
      return new Point(this.x + other.x, this.y + other.y);
    }
    manhattan() {
      return Math.abs(this.x) + Math.abs(this.y);
    }
  }
  let p = new Point(0, 0);
  for (let i = 0; i < n; i++) {
    p = p.add(new Point(i, 1));
  }
  return p.manhattan();
}`;

const classInherit = `function classInherit(n) {
  class Shape {
    constructor(x) {
      this.x = x;
    }
    area() {
      return this.x * this.x;
    }
  }
  class Square extends Shape {
    constructor(x) {
      super(x);
      this.label = "sq";
    }
    describe() {
      return this.label + ":" + this.area();
    }
  }
  let s = 0;
  for (let i = 0; i < n; i++) {
    const q = new Square(i % 10);
    s += q.area() + q.describe().length;
  }
  return s;
}`;

describe("构造器内联与非逃逸 new 标量替换", () => {
  it("基准形态：循环携带来的 Point 与循环内临时 Point 都被标量替换", () => {
    expectScalarized(classBasic, "classBasic");
    for (const n of [0, 1, 5, 30]) {
      expectVMMatchesNative(classBasic, "classBasic", [n]);
    }
    expect(roundTrip(classBasic, "classBasic", [12])).toBe(
      (
        new Function(`${classBasic}\nreturn classBasic;`)() as (
          n: number,
        ) => unknown
      )(12),
    );
  });

  it("派生类：super 构造器与子类字段共享字段槽，方法内嵌套调用也被展开", () => {
    expectScalarized(classInherit, "classInherit");
    for (const n of [0, 1, 7, 30]) {
      expectVMMatchesNative(classInherit, "classInherit", [n]);
    }
    expect(roundTrip(classInherit, "classInherit", [9])).toBe(
      (
        new Function(`${classInherit}\nreturn classInherit;`)() as (
          n: number,
        ) => unknown
      )(9),
    );
  });

  it("构造器表达式、常量字段与字段间读取", () => {
    const src = `function f(n) {
      class C {
        constructor(x) {
          const v = x * 2;
          this.a = v + 1;
          this.b = this.a * 3;
          this.c = "k";
          this[0] = x;
        }
        sum() { return this.a + this.b + this.c.length + this[0]; }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new C(i);
        s += q.sum();
      }
      return s;
    }`;
    expectScalarized(src, "f");
    for (const n of [0, 1, 10]) expectVMMatchesNative(src, "f", [n]);
  });

  it("构造器读取外部变量（load-up）与参数求值 / 写入顺序", () => {
    const src = `function f(n, out) {
      const k = 3;
      function log(tag, v) { out.push(tag + "=" + v); return v; }
      class C {
        constructor(a, b) {
          this.x = log("x", a) * k;
          this.y = log("y", b) + this.x;
        }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new C(log("a", i), log("b", i + 1));
        s += q.x + q.y;
      }
      return s;
    }`;
    expectScalarized(src, "f");
    compareWithLogs(src, "f", (log) => [4, log]);
  });

  it("构造器内调用抛错：catch 时机与原生一致", () => {
    const src = `function f(n, log) {
      function mayThrow(v) {
        if (v < 0) throw new RangeError("neg");
        return v;
      }
      class C {
        constructor(x) {
          this.x = mayThrow(x);
        }
      }
      let s = 0;
      for (let i = -2; i < n; i++) {
        try {
          const q = new C(i);
          s += q.x;
        } catch (e) {
          log.push(e.name + ":" + e.message);
          s += 100;
        }
      }
      return s;
    }`;
    expectScalarized(src, "f");
    compareWithLogs(src, "f", (log) => [5, log]);
    expectVMThrows(
      `function f() {
        function mayThrow() { throw new RangeError("boom"); }
        class C { constructor() { this.x = mayThrow(); } }
        return new C().x;
      }`,
      "f",
      "RangeError",
      [],
    );
  });

  it("闭包捕获 / Cell 帧下仍正确（新增字段槽随帧分配）", () => {
    const src = `function f(n) {
      let total = 0;
      const add = (v) => { total += v; };
      class C {
        constructor(x) { this.x = x; }
        square() { return this.x * this.x; }
      }
      for (let i = 0; i < n; i++) {
        const q = new C(i);
        add(q.square());
      }
      return total;
    }`;
    expectScalarized(src, "f");
    for (const n of [0, 4, 12]) expectVMMatchesNative(src, "f", [n]);
  });

  it("常量键、undefined 字段与嵌套在表达式中的构造", () => {
    const src = `function f(n) {
      class C {
        constructor(x) {
          const k = "a";
          this[k] = x;
          this.b = undefined;
          this.c = null;
        }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new C(i);
        s += q.a + (q.b === undefined ? 1 : 0) + (q.c === null ? 2 : 0);
      }
      return s;
    }`;
    expectScalarized(src, "f");
    for (const n of [0, 3, 8]) expectVMMatchesNative(src, "f", [n]);

    const exprSrc = `function f(n) {
      class C { constructor(x) { this.x = x; } }
      let s = 0;
      for (let i = 0; i < n; i++) {
        s += new C(i).x + new C(i + 1).x;
      }
      return s;
    }`;
    for (const n of [0, 3, 9]) expectVMMatchesNative(exprSrc, "f", [n]);
  });

  it("多类共存：只标量替换不逃逸的类，另一个类保持实例语义", () => {
    const src = `function f(n) {
      class A { constructor(x) { this.x = x; } }
      class B { constructor(y) { this.y = y; } get() { return this.y * 2; } }
      let s = 0;
      const keep = [];
      for (let i = 0; i < n; i++) {
        const a = new A(i);
        s += a.x;
        keep.push(new B(i));
      }
      for (let j = 0; j < keep.length; j++) s += keep[j].get();
      return s;
    }`;
    expectVMMatchesNative(src, "f", [4]);
    const nested = `function f(n) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        class C { constructor(v) { this.v = v; } }
        const q = new C(i);
        s += q.v;
      }
      return s;
    }`;
    expectVMMatchesNative(nested, "f", [5]);
  });

  it("类表达式与表达式语句形式的构造", () => {
    const src = `function f(n) {
      const C = class {
        constructor(x) { this.x = x; }
        twice() { return this.x * 2; }
      };
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new C(i);
        s += q.twice();
      }
      return s;
    }`;
    expectScalarized(src, "f");
    for (const n of [0, 5]) expectVMMatchesNative(src, "f", [n]);

    const extraArgs = `function f(n) {
      class C { constructor(x) { this.x = x; } }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new C(i, 99);
        s += q.x;
      }
      return s;
    }`;
    expectVMMatchesNative(extraArgs, "f", [5]);
  });

  it("派生类多字段与 super 参数求值顺序", () => {
    const src = `function f(n, log) {
      class Base {
        constructor(a, b) {
          log.push("base:" + a + "," + b);
          this.a = a;
          this.b = b;
        }
        sum() { return this.a + this.b; }
      }
      class Sub extends Base {
        constructor(x) {
          super(x + 1, x * 2);
          log.push("sub:" + x);
          this.c = x + 3;
        }
        total() { return this.c + this.sum(); }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new Sub(i);
        s += q.total();
      }
      return s;
    }`;
    expectScalarized(src, "f");
    compareWithLogs(src, "f", (log) => [4, log]);

    // 方法体里先调用 this.sum() 再把 this 保存到临时槽的形态：内联会丢弃
    // 含写入的区间，保守跳过该调用点后仍必须与原生一致。
    const callFirst = `function f(n) {
      class Base {
        constructor(x) { this.x = x; }
        sum() { return this.x + 1; }
      }
      class Sub extends Base {
        constructor(x) { super(x); this.y = x * 2; }
        total() { return this.sum() + this.y; }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new Sub(i);
        s += q.total();
      }
      return s;
    }`;
    expectVMMatchesNative(callFirst, "f", [5]);
  });

  it("逃逸或不可证明场景保持原构造调用且语义一致", () => {
    const cases: string[] = [
      // 返回实例：对象逃逸到宿主。
      `function f(x) {
        class C { constructor(v) { this.x = v; } }
        const q = new C(x);
        return q;
      }`,
      // 存入数组。
      `function f(n) {
        class C { constructor(v) { this.x = v; } }
        const arr = [];
        for (let i = 0; i < n; i++) {
          const q = new C(i);
          arr.push(q);
        }
        return arr.map((c) => c.x);
      }`,
      // instanceof / 原型观察实例身份。
      `function f(n) {
        class C { constructor(v) { this.x = v; } }
        const q = new C(n);
        return [q instanceof C, Object.getPrototypeOf(q) === C.prototype, q.x];
      }`,
      // 方法含循环（多块）不可内联：对象作为 this 逃逸到调用。
      `function f(n) {
        class C {
          constructor(v) { this.x = v; }
          calc() { let s = 0; for (let j = 0; j < 3; j++) s += this.x + j; return s; }
        }
        let s = 0;
        for (let i = 0; i < n; i++) {
          const q = new C(i);
          s += q.calc();
        }
        return s;
      }`,
      // 构造后修改字段。
      `function f(n) {
        class C { constructor(v) { this.x = v; } }
        const q = new C(n);
        q.x += 5;
        return q.x;
      }`,
      // 构造器返回对象覆盖实例。
      `function f(x) {
        class C { constructor(v) { this.x = v; return { y: v + 1 }; } }
        const q = new C(x);
        return [q.x, q.y];
      }`,
      // 构造结果直接作为表达式属性读取（不是绑定）。
      `function f(x) {
        class C { constructor(v) { this.x = v; } }
        return new C(x).x;
      }`,
    ];
    for (const src of cases) {
      expectFallback(src, "f");
      expectVMMatchesNative(src, "f", [4]);
    }
  });

  it("私有字段 / 访问器 / 原型污染场景回退且语义一致", () => {
    const privateSrc = `function f(n) {
      class C {
        #x;
        constructor(v) { this.#x = v; }
        get() { return this.#x; }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new C(i);
        s += q.get();
      }
      return s;
    }`;
    expectVMMatchesNative(privateSrc, "f", [5]);

    const accessorSrc = `function f(n) {
      let calls = 0;
      class C {
        constructor(v) { this._v = v; }
        get x() { calls++; return this._v; }
        set x(v) { calls++; this._v = v; }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const q = new C(i);
        s += q.x;
      }
      return [s, calls];
    }`;
    expectVMMatchesNative(accessorSrc, "f", [5]);

    const pollutionSrc = `function f(n) {
      let calls = 0;
      try {
        Object.defineProperty(Object.prototype, "bvX", {
          configurable: true,
          set(v) { calls++; this._v = v; },
        });
        class C { constructor(v) { this.bvX = v; } }
        const q = new C(n);
        return [calls, q.bvX, q._v];
      } finally {
        delete Object.prototype.bvX;
      }
    }`;
    expectVMMatchesNative(pollutionSrc, "f", [7]);
    expectFallback(pollutionSrc, "f");
  });

  it("条件分支里的构造点保持语义", () => {
    const src = `function f(flag, x) {
      class C { constructor(v) { this.x = v; } }
      let q;
      if (flag) q = new C(x);
      else q = new C(x + 1);
      return q.x;
    }`;
    expectVMMatchesNative(src, "f", [true, 3]);
    expectVMMatchesNative(src, "f", [false, 3]);
    expectVMMatchesNative(src, "f", ["truthy", 5]);
  });
});
