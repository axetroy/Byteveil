/**
 * 位运算常量累加融合（BIT_*_CONST_ACCUMULATE_LOCAL）的差分回归测试。
 *
 * `x <<= 1` 等右操作数为常量的位运算复合赋值，原展开为
 * `LOAD_LOCAL; BINARY_CONST; STORE_LOCAL` 三条指令，融合后一条。
 * 这里验证融合后语义与原生逐位一致，含 BigInt 与写法变体。
 */
import { describe, it } from "vitest";

import { expectVMMatchesNative } from "./helpers.js";

describe("位运算常量累加融合（bit-accum-const）", () => {
  it("移位常量（<<= >>= >>>=）与原生一致", () => {
    expectVMMatchesNative(
      `function f(a) {
        let x = a;
        x <<= 1; x >>= 2; x >>>= 1;
        return x;
      }`,
      "f",
      [-64],
    );
  });

  it("位运算常量（&= |= ^=）与原生一致", () => {
    expectVMMatchesNative(
      `function f(a) {
        let x = a;
        x &= 0xff; x |= 16; x ^= 7;
        return x;
      }`,
      "f",
      [1234],
    );
  });

  it("循环内位运算常量累加与原生一致", () => {
    expectVMMatchesNative(
      `function f(n) {
        let x = 1;
        for (let i = 0; i < n; i++) { x <<= 1; x |= 3; x ^= 5; }
        return x;
      }`,
      "f",
      [10],
    );
  });

  it("BigInt 位运算常量与原生一致", () => {
    expectVMMatchesNative(
      `function f(a) {
        let x = a;
        x <<= 2n; x >>= 1n;
        return x;
      }`,
      "f",
      [0xfn],
    );
  });
});
