/**
 * VM 指令步数预算：缺省不限制合法程序步数，仅当宿主显式设置 maxSteps 时
 * 拦截死循环。曾经把 1,000,000 步写死为默认值，导致 100,000 次尾调用的
 * Test262 用例被误判为死循环。
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

const SRC = `function f(n) {
  if (n === 0) return 42;
  return f(n - 1);
}`;

describe("VM 指令步数预算", () => {
  it("缺省不限制步数：超过一百万步的递归调用仍正常返回", () => {
    const { module } = compile(SRC, {
      functionName: "f",
      sourceType: "script",
    });
    expect(executeFunction(module, 0, { args: [400_000] })).toBe(42);
    // 确认该用例本身确实超过旧版写死的一百万步预算，避免测试空转。
    expect(() =>
      executeFunction(module, 0, { args: [400_000], maxSteps: 1_000_000 }),
    ).toThrow(/execution exceeded 1000000 instructions/);
  });

  it("显式 maxSteps 超限时抛错终止", () => {
    const { module } = compile(SRC, {
      functionName: "f",
      sourceType: "script",
    });
    expect(() =>
      executeFunction(module, 0, { args: [400_000], maxSteps: 1_000 }),
    ).toThrow(/execution exceeded 1000 instructions/);
  });
});
