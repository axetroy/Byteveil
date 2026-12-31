/**
 * 对象属性复合赋值融合（PROP_ACCUM_* × CONST/LOCAL）的差分回归测试。
 *
 * 覆盖 10 个 opcode（426–435）：
 *   PROP_ACCUM_{ADD,SUB,MUL,DIV,MOD}_LOCAL         obj.prop op= local
 *   PROP_ACCUM_{ADD,SUB,MUL,DIV,MOD}_CONST_LOCAL   obj.prop op= const
 *
 * 原展开形态：属性读取 + 运算 + 写回，融合为 1 条。
 */
import { describe, it } from "vitest";

import { expectVMMatchesNative } from "./helpers.js";

describe("对象属性复合赋值融合（SUB/MUL/DIV/MOD × CONST/LOCAL）", () => {
  it("obj.prop -= const", () => {
    expectVMMatchesNative(
      `function f(obj) {
        obj.a = 10;
        obj.a -= 3;
        obj.b = 20;
        obj.b -= 7;
        return obj.a + obj.b;
      }`,
      "f",
      [{ a: 10, b: 20 }],
    );
  });

  it("obj.prop -= local", () => {
    expectVMMatchesNative(
      `function f(obj, delta) {
        obj.a = 10;
        obj.a -= delta;
        obj.b = 20;
        obj.b -= delta;
        return obj.a + obj.b;
      }`,
      "f",
      [{ a: 10, b: 20 }, 5],
    );
  });

  it("obj.prop *= const", () => {
    expectVMMatchesNative(
      `function f(obj) {
        obj.a = 3;
        obj.a *= 4;
        obj.b = 5;
        obj.b *= 6;
        return obj.a + obj.b;
      }`,
      "f",
      [{ a: 3, b: 5 }],
    );
  });

  it("obj.prop *= local", () => {
    expectVMMatchesNative(
      `function f(obj, factor) {
        obj.a = 3;
        obj.a *= factor;
        obj.b = 5;
        obj.b *= factor;
        return obj.a + obj.b;
      }`,
      "f",
      [{ a: 3, b: 5 }, 2],
    );
  });

  it("obj.prop /= const", () => {
    expectVMMatchesNative(
      `function f(obj) {
        obj.a = 12;
        obj.a /= 3;
        obj.b = 20;
        obj.b /= 4;
        return obj.a + obj.b;
      }`,
      "f",
      [{ a: 12, b: 20 }],
    );
  });

  it("obj.prop /= local", () => {
    expectVMMatchesNative(
      `function f(obj, divisor) {
        obj.a = 12;
        obj.a /= divisor;
        obj.b = 20;
        obj.b /= divisor;
        return obj.a + obj.b;
      }`,
      "f",
      [{ a: 12, b: 20 }, 2],
    );
  });

  it("obj.prop %= const", () => {
    expectVMMatchesNative(
      `function f(obj) {
        obj.a = 17;
        obj.a %= 5;
        obj.b = 23;
        obj.b %= 7;
        return obj.a + obj.b;
      }`,
      "f",
      [{ a: 17, b: 23 }],
    );
  });

  it("obj.prop %= local", () => {
    expectVMMatchesNative(
      `function f(obj, mod) {
        obj.a = 17;
        obj.a %= mod;
        obj.b = 23;
        obj.b %= mod;
        return obj.a + obj.b;
      }`,
      "f",
      [{ a: 17, b: 23 }, 5],
    );
  });

  it("混合复合赋值（+= -= *= /= %=）", () => {
    expectVMMatchesNative(
      `function f(obj, x) {
        obj.a = 10;
        obj.a += x;
        obj.a -= 3;
        obj.a *= 2;
        obj.a /= 4;
        obj.a %= 3;
        return obj.a;
      }`,
      "f",
      [{ a: 10 }, 5],
    );
  });
});
