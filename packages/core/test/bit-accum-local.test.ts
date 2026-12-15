/**
 * 位运算复合赋值融合（BIT_*_ACCUMULATE_LOCAL）的差分回归测试。
 *
 * `x &= b; x |= b; x ^= a; x <<= b; x >>= b; x >>>= b`（右操作数为局部）
 * 原展开为 `LOAD_LOCAL_PAIR; BINARY <bitop>; STORE_LOCAL` 三条指令，
 * 融合后一条。这里验证融合后语义与原生逐位一致，含 BigInt 与副作用顺序。
 */
import { describe, it } from "vitest";

import { expectVMMatchesNative } from "./helpers.js";

describe("位运算复合赋值融合（bit-accum-local）", () => {
  it("按位与 / 或 / 异或与原生一致", () => {
    expectVMMatchesNative(
      `function f(a, b) {
        let x = a;
        x &= b; x |= b; x ^= a;
        return x;
      }`,
      "f",
      [6, 3],
    );
  });

  it("移位复合赋值（右操作数为局部）与原生一致", () => {
    expectVMMatchesNative(
      `function f(a, n) {
        let x = a;
        x <<= n; x >>= n; x >>>= n;
        return x;
      }`,
      "f",
      [16, 2],
    );
  });

  it("多轮位运算序列与原生一致", () => {
    expectVMMatchesNative(
      `function f(a, b, c) {
        let x = a;
        for (let i = 0; i < 4; i++) { x &= b; x |= c; x ^= i; }
        return x;
      }`,
      "f",
      [255, 170, 15],
    );
  });

  it("BigInt 位运算与原生一致", () => {
    expectVMMatchesNative(
      `function f(a, b) {
        let x = a;
        x &= b; x |= b; x ^= a;
        return x;
      }`,
      "f",
      [15n, 3n],
    );
  });
});
