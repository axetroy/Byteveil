/**
 * 差分：空 dispose 且绑定未引用的 using 声明的编译期折叠。
 *
 * 全局 Symbol 与 Symbol.dispose 保持内建时，`using x = { [Symbol.dispose]() {} }`
 * 中资源对象构造与释放调用都不可观察，可直接跳过；一旦 Symbol 被改写、
 * 存在词法遮蔽或自定义全局对象，必须回退原 using 路径保持语义。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";
import { createExecutor, executeFunction } from "@byteveil/core/advanced";

type Outcome = { value?: unknown; error?: string };

function outcome(run: () => unknown): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    return {
      error: (error as { constructor?: { name?: string } })?.constructor?.name,
    };
  }
}

function compileFunction(source: string, name = "f") {
  return compile(source, { functionName: name, sourceType: "script" }).module;
}

describe("差分：空 dispose 的 using 折叠", () => {
  it("循环内空 dispose using 编译为守卫快路径且结果正确", () => {
    const source = `function f(n) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        using res = { [Symbol.dispose]() {} };
        s += i;
      }
      return s;
    }`;
    const module = compileFunction(source);
    const asm = disassemble(module);
    expect(asm).toContain("IS_INTRINSIC_SYMBOL_DISPOSE");
    expect(asm).toContain("USING 0");
    expect(executeFunction(module, 0, { args: [10] })).toBe(45);

    const arrowSource = `function f() {
      let done = 0;
      {
        using res = { [Symbol.dispose]: () => {} };
        done = 1;
      }
      return done;
    }`;
    const arrow = compileFunction(arrowSource);
    expect(disassemble(arrow)).toContain("IS_INTRINSIC_SYMBOL_DISPOSE");
    expect(executeFunction(arrow, 0, { args: [] })).toBe(1);
  });

  it("非空 dispose、被引用绑定与 await using 保持原行为", () => {
    const nonEmpty = `function f() {
      let disposed = 0;
      {
        using res = { [Symbol.dispose]() { disposed += 1; } };
      }
      return disposed;
    }`;
    const nonEmptyModule = compileFunction(nonEmpty);
    expect(disassemble(nonEmptyModule)).not.toContain(
      "IS_INTRINSIC_SYMBOL_DISPOSE",
    );
    expect(executeFunction(nonEmptyModule, 0, { args: [] })).toBe(1);

    const referenced = `function f() {
      using res = { [Symbol.dispose]() {} };
      return typeof res[Symbol.dispose];
    }`;
    const referencedModule = compileFunction(referenced);
    expect(disassemble(referencedModule)).not.toContain(
      "IS_INTRINSIC_SYMBOL_DISPOSE",
    );
    expect(executeFunction(referencedModule, 0, { args: [] })).toBe("function");

    const mixed = `function f() {
      const log = [];
      {
        using fast = { [Symbol.dispose]() {} };
        using slow = { [Symbol.dispose]() { log.push("slow"); } };
      }
      return log.join(",");
    }`;
    expect(executeFunction(compileFunction(mixed), 0, { args: [] })).toBe(
      "slow",
    );
  });

  it("全局 Symbol 被改写时守卫为假并回退原路径", () => {
    const source = `function f(n) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        using res = { [Symbol.dispose]() {} };
        s += i;
      }
      return s;
    }`;
    const module = compileFunction(source);
    const executor = createExecutor(module);
    const original = globalThis.Symbol;
    const intrinsicDispose = Symbol.dispose;
    // 先运行一次正常路径，让运行时缓存内建同步释放键。
    expect(executeFunction(compileFunction(source), 0, { args: [2] })).toBe(1);
    try {
      let reads = 0;
      const fake = {
        get dispose() {
          reads++;
          return intrinsicDispose;
        },
      };
      (globalThis as { Symbol: unknown }).Symbol = fake;
      expect(executor.call(0, [3])).toBe(3);
      expect(reads).toBe(3);

      reads = 0;
      (globalThis as { Symbol: unknown }).Symbol = { dispose: "x" };
      expect(outcome(() => executor.call(0, [2]))).toEqual({
        error: "TypeError",
      });
      expect(reads).toBe(0);
    } finally {
      (globalThis as { Symbol: unknown }).Symbol = original;
    }
  });

  it("词法遮蔽或自定义全局对象不走快路径且语义一致", () => {
    const shadowed = `function f() {
      const Symbol = { dispose: globalThis.Symbol.dispose };
      using res = { [Symbol.dispose]() {} };
      return 1;
    }`;
    const shadowedModule = compileFunction(shadowed);
    expect(disassemble(shadowedModule)).not.toContain(
      "IS_INTRINSIC_SYMBOL_DISPOSE",
    );
    expect(executeFunction(shadowedModule, 0, { args: [] })).toBe(1);

    const source = `function f() {
      using res = { [Symbol.dispose]() {} };
      return 1;
    }`;
    const module = compileFunction(source);
    expect(
      executeFunction(module, 0, {
        args: [],
        globalObject: { Symbol: { dispose: Symbol.dispose } },
      }),
    ).toBe(1);
  });
});
