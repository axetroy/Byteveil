/**
 * 对象属性复合赋值融合（SUB/MUL/DIV/MOD × CONST/LOCAL）的差分回归测试。
 *
 * 覆盖 8 个新 opcode（215–222）：
 *   SUB_PROP_ACCUMULATE_CONST (215)  obj.prop -= const
 *   SUB_PROP_ACCUMULATE_LOCAL (216)  obj.prop -= local
 *   MUL_PROP_ACCUMULATE_CONST (217)  obj.prop *= const
 *   MUL_PROP_ACCUMULATE_LOCAL (218)  obj.prop *= local
 *   DIV_PROP_ACCUMULATE_CONST (219)  obj.prop /= const
 *   DIV_PROP_ACCUMULATE_LOCAL (220)  obj.prop /= local
 *   MOD_PROP_ACCUMULATE_CONST (221)  obj.prop %= const
 *   MOD_PROP_ACCUMULATE_LOCAL (222)  obj.prop %= local
 *
 * 原展开形态：LOAD_LOCAL obj; GET_PROPERTY_CONST key; BINARY_CONST op k / LOAD_LOCAL src; BINARY op; STORE_LOCAL obj
 * 5 条指令，融合为 1 条。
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
