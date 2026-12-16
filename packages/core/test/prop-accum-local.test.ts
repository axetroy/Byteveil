/**
 * 属性累加融合（accum-prop-local-local）的差分回归测试。
 *
 * `obj.prop += local` 原展开为：
 *   GET_PROPERTY_LOCAL_CONST obj_slot key_index
   LOAD_LOCAL local_slot
   BINARY +
   STORE_LOCAL obj_slot
 * 五条指令，融合为一条 ACCUM_PROP_ACCUMULATE_LOCAL obj_slot key_index local_slot。
 */
import { describe, it } from "vitest";

import { expectVMMatchesNative } from "./helpers.js";

describe("属性累加融合（accum-prop-local-local）", () => {
  it("obj.prop += local 差分测试", () => {
    expectVMMatchesNative(
      `function f(obj, inc) {
        obj.a = 1;
        obj.a += inc;
        obj.b = 2;
        obj.b += inc;
        obj.c = 3;
        obj.c += inc;
        return obj.a + obj.b + obj.c;
      }`,
      "f",
      [{ a: 1, b: 2, c: 3 }, 10],
    );
  });

  it("多次累加同一属性（局部操作数）", () => {
    expectVMMatchesNative(
      `function f(obj, delta) {
        obj.x = 10;
        obj.x += delta;
        obj.x += delta;
        return obj.x;
      }`,
      "f",
      [{ x: 10 }, 5],
    );
  });

  it("多属性累加（局部操作数）", () => {
    expectVMMatchesNative(
      `function f(obj, delta) {
        obj.a = 10;
        obj.b = 20;
        obj.c = 30;
        obj.d = 40;
        obj.a += delta;
        obj.b += delta;
        obj.c += delta;
        obj.d += delta;
        return obj.a + obj.b + obj.c + obj.d;
      }`,
      "f",
      [{ a: 10, b: 20, c: 30, d: 40 }, 1],
    );
  });

  it("未初始化属性累加（undefined + local = NaN）", () => {
    expectVMMatchesNative(
      `function f(obj, delta) {
        obj.newProp += delta;
        return obj.newProp;
      }`,
      "f",
      [{ a: 1 }, 5],
    );
  });
});
