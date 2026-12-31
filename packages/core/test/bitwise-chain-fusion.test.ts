/**
 * 位运算链融合（BITWISE_CHAIN）的差分回归测试。
 *
 * 编译器把连续的「读槽 / 常量 / 位运算 / 写槽」编排成计划，一条指令在运行时
 * 的小循环里跑完整段计算。这里守住：该融合时会融合、语义与原生一致（BigInt、
 * 字符串与对象的隐式转换、TDZ / const / 命名函数表达式绑定），以及短链不融合。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

/** 编译并反汇编，返回文本便于断言是否出现 BITWISE_CHAIN。 */
function assembly(source: string): string {
  const { module } = compile(source, {
    functionName: "f",
    sourceType: "script",
  });
  return disassemble(module);
}

describe("位运算链融合（BITWISE_CHAIN）", () => {
  it("循环里的连续位运算语句整体进入 LOOP_PLAN 程序计划", () => {
    const source = `function f(n) {
      let r = 0;
      for (let i = 0; i < n; i++) {
        r = ((r & i) | (i ^ 1)) >>> 1;
        r = r ^ (i & 3);
      }
      return r;
    }`;
    const asm = assembly(source);
    expect(asm).toContain("LOOP_PLAN");
    expectVMMatchesNative(source, "f", [500]);
  });

  it("两条连续位运算语句合并后与原生一致", () => {
    const source = `function f(a, b, c) {
      let x = 0;
      let y = 0;
      x = (a & c) | (b ^ 5);
      y = (x & a) ^ (c | 3);
      return x * 31 + y;
    }`;
    expect(assembly(source)).toContain("BITWISE_CHAIN");
    for (const [a, b, c] of [
      [6, 3, 1],
      [0, -1, 255],
      [1234567, 7654321, 0x55aa],
    ]) {
      expectVMMatchesNative(source, "f", [a, b, c]);
    }
  });

  it("BigInt 位运算与原生一致", () => {
    const source = `function f(a, b) {
      let r = a;
      r = (r & b) | (b ^ 1n);
      r = r >> 1n;
      return r;
    }`;
    expectVMMatchesNative(source, "f", [15n, 6n]);
  });

  it("字符串与带 valueOf 的对象按原生规则转换", () => {
    const source = `function f(a, b) {
      let r = a;
      r = (r & b) | 1;
      r = r ^ 3;
      return r;
    }`;
    expectVMMatchesNative(source, "f", ["7", 5]);
    expectVMMatchesNative(source, "f", [
      { valueOf: () => 12 },
      { valueOf: () => 10 },
    ]);
  });

  it("链内读取 TDZ 绑定仍抛 ReferenceError", () => {
    expectVMThrows(
      `function f() {
        let r = 0;
        r = (r & 1) | (tdzVar & 3);
        let tdzVar = 5;
        return r;
      }`,
      "f",
      "ReferenceError",
    );
  });

  it("链内写入 const 绑定仍抛 TypeError", () => {
    expectVMThrows(
      `function f() {
        const c = 1;
        let r = c;
        c = (r & 3) | (r ^ 1);
        return c;
      }`,
      "f",
      "TypeError",
    );
  });

  it("命名函数表达式名称绑定在非严格模式下静默丢弃", () => {
    const source = `function f() {
      var g = function self() {
        let r = 5;
        self = (r & 3) | (r ^ 1);
        return typeof self;
      };
      return g();
    }`;
    expectVMMatchesNative(source, "f");
  });

  it("平坦帧（仅参数运算）与原生一致", () => {
    const source = `function f(a, b) {
      a = (a & b) | 1;
      b = (a ^ 7) >>> 1;
      return a + b;
    }`;
    expectVMMatchesNative(source, "f", [13, 6]);
  });

  it("短链与含非位运算的表达式不融合", () => {
    expect(assembly(`function f(a, b) { return a & b; }`)).not.toContain(
      "BITWISE_CHAIN",
    );
    const mixed = assembly(`function f(a, b) {
      let r = a + b;
      r = r & 7;
      return r;
    }`);
    expect(mixed).not.toContain("BITWISE_CHAIN");
  });
});
