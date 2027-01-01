/**
 * 类方法 / 访问器虚调用内联：void 返回值补齐。
 *
 * 单块方法或 getter 体可能是 `return;` / 空体（不向栈压值），内联到表达式
 * 位置时必须补 `push-undefined`，否则后续调用点会栈下溢或读取错位。
 * 同时收录 fuzz 收缩后的类场景回归。
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

function rootOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  const ops: string[] = [];
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) ops.push(instruction.op);
  }
  return ops;
}

describe("类方法内联的 void 返回处理", () => {
  it("空方法体 / 显式 return; / 空 getter 内联后值为 undefined", () => {
    const src = `function f(n) {
      class C {
        #secret = 1;
        m() {}
        r() { return; }
        get g() {}
        read() { return this.#secret; }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const c = new C();
        const a = c.m();
        const b = c.r();
        const d = c.g;
        if (a === undefined) s += 1;
        if (b === undefined) s += 2;
        if (d === undefined) s += 4;
        c.m();
        s += c.read();
      }
      return s;
    }`;
    // 私有字段阻止了实例标量替换，m / r / g 的调用点仍由虚调用内联展开，
    // 只剩不可内联的私有字段读取方法 read()。
    expect(rootOps(src).filter((op) => op === "call")).toHaveLength(1);
    for (const n of [0, 1, 5]) expectVMMatchesNative(src, "f", [n]);
  });

  it("getter 内联体里的 void 方法调用不破坏栈平衡", () => {
    const src = `function f(n) {
      class C {
        #secret = 1;
        constructor(v) { this.v = v; }
        touch() {}
        get total() { return this.touch() === undefined ? this.v : -1; }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const c = new C(i);
        s += c.total;
      }
      return s;
    }`;
    for (const n of [0, 4]) expectVMMatchesNative(src, "f", [n]);
  });

  it("void 方法内联后作为语句与表达式均与原生一致", () => {
    const src = `function f(n) {
      const log = [];
      class C {
        #brand = 1;
        noop() {}
        explicit() { return; }
        mark(v) { log.push(v); }
      }
      let s = 0;
      for (let i = 0; i < n; i++) {
        const c = new C();
        c.noop();
        c.explicit();
        const r = c.noop();
        s += r === undefined ? 1 : 0;
        c.mark(i);
      }
      return [s, log.length, log.join(",")];
    }`;
    for (const n of [0, 3]) expectVMMatchesNative(src, "f", [n]);
  });
});

describe("fuzz 类场景回归（空 getter + 空方法内联）", () => {
  it("收缩后的 getter-only 赋值抛 TypeError 与原生一致", () => {
    const src = `function f(a, b) {
      class v0 {
        constructor(x) {}
        value() {}
        static tag() {}
      }
      class v1 extends v0 {
        constructor(x, y) {
          super(x);
        }
        get total() {
          return this.value() * 2 + this.y;
        }
      }
      const v5 = new v1(a, b);
      const v6 = v5.total;
      v5.total = (b ?? b);
      return [v6, v5.total, v5.compute((a % a)), v1.v4];
    }`;
    expectVMThrows(src, "f", "TypeError", [13.399999999999999, 7]);
  });

  it("完整类场景：getter / setter / 私有成员 / 静态块与原生一致", () => {
    const src = `function f(a, b) {
      class v0 {
        constructor(x) {
          this.x = x;
          this.extra = undefined;
        }
        value() {
          return this.x + this.extra;
        }
        static tag() {
          return (typeof b);
        }
      }
      class v1 extends v0 {
        #secretv2 = (a <= a);
        static v4 = b;
        constructor(x, y) {
          super(x);
          this.y = y;
        }
        get total() {
          return this.value() * 2 + this.y;
        }
        set total(v) {
          this.y = v;
        }
        #hiddenv3(z) {
          return this.#secretv2 + z;
        }
        compute(z) {
          return this.total + this.#hiddenv3(z) + v1.v4;
        }
        static {
          this.v4 += (b + 1);
        }
      }
      const v5 = new v1(a, b);
      const v6 = v5.total;
      v5.total = (b ?? b);
      return [
        v6,
        v5.total,
        v5.compute((a % a)),
        v5 instanceof v1,
        v5 instanceof v0,
        v1.tag(),
        v1.v4,
      ];
    }`;
    expectVMMatchesNative(src, "f", [13.399999999999999, 7]);
  });
});

describe("通用小函数与自递归内联的 void 返回", () => {
  it("空体 / return; 箭头函数内联后补齐 undefined", () => {
    const src = `function f(n) {
      const noop = (x) => {};
      const early = (x) => { return; };
      let s = 0;
      for (let i = 0; i < n; i++) {
        const a = noop(i);
        const b = early(i);
        if (a === undefined) s += 1;
        if (b === undefined) s += 2;
        noop(i);
      }
      return s;
    }`;
    for (const n of [0, 3]) expectVMMatchesNative(src, "f", [n]);
  });

  it("递归 void 函数自内联后返回 undefined 且不破坏栈", () => {
    const src = `function f(n) {
      if (n <= 0) {
        return;
      }
      if (n % 2 === 0) {
        f(n - 1);
      } else {
        f(n - 2);
      }
    }`;
    for (const n of [0, 1, 5]) expectVMMatchesNative(src, "f", [n]);
  });
});
