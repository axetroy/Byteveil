/**
 * 属性累加融合（accum-prop-const-local）的差分回归测试。
 *
 * `obj.prop += const` 原展开为：
 *   GET_PROPERTY_LOCAL_CONST obj_slot key_index
   BINARY_CONST op const_index
   STORE_LOCAL tmp_slot
   LOAD_LOCAL_PAIR obj_slot key_index
   LOAD_LOCAL tmp_slot
   STORE_PROPERTY
 * 七条指令，融合为一条 ACCUM_PROP_CONST_LOCAL obj_slot key_index const_index。
 */
import { describe, it } from "vitest";

import { expectVMMatchesNative } from "./helpers.js";

describe("属性累加融合（accum-prop-const-local）", () => {
  it("obj.prop += const 差分测试", () => {
    expectVMMatchesNative(
      `function f(obj) {
        obj.a = 1;
        obj.a += 1;
        obj.b = 2;
        obj.b += 2;
        obj.c = 3;
        obj.c += 3;
        return obj.a + obj.b + obj.c;
      }`,
      "f",
      [{ a: 1, b: 2, c: 3 }],
    );
  });

  it("多次累加同一属性", () => {
    expectVMMatchesNative(
      `function f(obj) {
        obj.x = 10;
        obj.x += 5;
        obj.x += 10;
        return obj.x;
      }`,
      "f",
      [{ x: 10 }],
    );
  });

  it("多属性累加", () => {
    expectVMMatchesNative(
      `function f(obj) {
        obj.a = 10;
        obj.b = 20;
        obj.c = 30;
        obj.d = 40;
        obj.a += 1;
        obj.b += 2;
        obj.c += 3;
        obj.d += 4;
        return obj.a + obj.b + obj.c + obj.d;
      }`,
      "f",
      [{ a: 10, b: 20, c: 30, d: 40 }],
    );
  });

  it("未初始化属性累加（undefined + const = NaN）", () => {
    expectVMMatchesNative(
      `function f(obj) {
        obj.newProp += 5;
        return obj.newProp;
      }`,
      "f",
      [{ a: 1 }],
    );
  });
});
