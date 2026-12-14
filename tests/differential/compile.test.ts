import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { executeFunction, makeVMFunction } from "@byteveil/core/advanced";

/**
 * 跨包差分：编译受限 JS 函数并用 VM 执行，与原生结果对比。
 * 这是 M2 验收的核心——子集内函数能自动编译为字节码且语义一致。
 */

function native(source: string, name: string): (...args: unknown[]) => unknown {
  return new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
}

function runVM(source: string, name: string, args: unknown[]): unknown {
  const { module } = compile(source, { functionName: name });
  return executeFunction(module, 0, { args });
}

describe("差分：编译 → 执行", () => {
  it("fib 递归 + 分支", () => {
    const src = `function fib(n) { if (n < 2) { return n; } return fib(n - 1) + fib(n - 2); }`;
    for (const n of [0, 1, 5, 8]) {
      const { module } = compile(src, { functionName: "fib" });
      // 递归依赖全局 fib，注入指向函数 #0 的 VM 句柄。
      const vm = executeFunction(module, 0, {
        args: [n],
        globalObject: { fib: makeVMFunction(0) },
      });
      expect(vm).toBe(native(src, "fib")(n));
    }
  });

  it("循环 + 复合赋值", () => {
    const src = `function sumSquares(n) { let s = 0; for (let i = 0; i <= n; i++) { s += i * i; } return s; }`;
    for (const n of [0, 3, 6]) {
      expect(runVM(src, "sumSquares", [n])).toBe(native(src, "sumSquares")(n));
    }
  });
});
