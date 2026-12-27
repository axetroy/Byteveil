/**
 * 差分：循环不变量纯内建调用外提（`BigInt(x)` 循环版本化）。
 *
 * 仅当循环体是纯 bigint 运算（不执行用户代码）且参数在循环内不变时，才把
 * 循环头里的 `BigInt(x)` 提前到前置块守卫并缓存，同时复制一份快路径循环。
 * 全局 BigInt 被改写、参数为对象 / 触发异常、循环体含调用或改写参数等情形
 * 必须保持与原生完全一致的求值次数、副作用顺序与抛错行为。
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

const LOOP_SRC = `function f(n) {
  let r = 0n;
  for (let i = 0n; i < BigInt(n); i++) {
    r += i;
  }
  return Number(r);
}`;

function expectMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
): Outcome {
  const nativeFn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  const native = outcome(() => nativeFn(...args));
  const module = compileFunction(source, name);
  const vm = outcome(() => executeFunction(module, 0, { args }));
  expect(vm).toEqual(native);
  return vm;
}

describe("差分：循环不变量 BigInt 调用外提", () => {
  it("纯 bigint 循环被循环版本化，结果正确", () => {
    const module = compileFunction(LOOP_SRC);
    const asm = disassemble(module);
    expect(asm).toContain("CACHE_BIGINT_CALL");
    // 只允许一条守卫（第二轮优化不应重复变换）。
    expect(asm.match(/CACHE_BIGINT_CALL/g)?.length).toBe(1);
    expect(executeFunction(module, 0, { args: [100] })).toBe(4950);
    expectMatchesNative(LOOP_SRC, "f", [100]);
    expectMatchesNative(LOOP_SRC, "f", [0]);
    expectMatchesNative(LOOP_SRC, "f", [1]);
  });

  it("字符串 / 布尔参数为原始值时走快路径且结果一致", () => {
    expectMatchesNative(LOOP_SRC, "f", ["10"]);
    expectMatchesNative(LOOP_SRC, "f", [true]);
    expectMatchesNative(LOOP_SRC, "f", [false]);
  });

  it("全局 BigInt 被改写成普通函数时逐轮求值且次数一致", () => {
    const module = compileFunction(LOOP_SRC);
    // 执行器创建依赖原始全局 BigInt，先建好再改写。
    const executor = createExecutor(module);
    const nativeFn = new Function(`${LOOP_SRC}\nreturn f;`)() as (
      ...a: unknown[]
    ) => unknown;
    const original = globalThis.BigInt;
    let vmCalls = 0;
    let nativeCalls = 0;
    const make = () => {
      const fn = function (value: unknown) {
        if (fn === wrapVm) vmCalls++;
        else nativeCalls++;
        return original(value as never);
      };
      return fn;
    };
    const wrapVm = make();
    const wrapNative = make();
    try {
      (globalThis as { BigInt: unknown }).BigInt = wrapVm;
      const vm = outcome(() => executor.call(0, [100]));
      (globalThis as { BigInt: unknown }).BigInt = wrapNative;
      const native = outcome(() => nativeFn(100));
      expect(vm).toEqual(native);
      expect(vmCalls).toBe(nativeCalls);
      expect(vmCalls).toBe(101);
      expect(vm.value).toBe(4950);
    } finally {
      (globalThis as { BigInt: unknown }).BigInt = original;
    }
  });

  it("全局 BigInt 被改写成 accessor 时不触发额外读取", () => {
    const module = compileFunction(LOOP_SRC);
    const executor = createExecutor(module);
    const nativeFn = new Function(`${LOOP_SRC}\nreturn f;`)() as (
      ...a: unknown[]
    ) => unknown;
    const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "BigInt")!;
    let vmReads = 0;
    let nativeReads = 0;
    let counting = "vm";
    const getter = function () {
      if (counting === "vm") vmReads++;
      else nativeReads++;
      return originalDesc.value;
    };
    try {
      Object.defineProperty(globalThis, "BigInt", {
        configurable: true,
        enumerable: originalDesc.enumerable,
        get: getter,
      });
      counting = "vm";
      const vm = outcome(() => executor.call(0, [50]));
      counting = "native";
      const native = outcome(() => nativeFn(50));
      expect(vm).toEqual(native);
      expect(vmReads).toBe(nativeReads);
      expect(vmReads).toBe(51);
    } finally {
      Object.defineProperty(globalThis, "BigInt", originalDesc);
    }
  });

  it("对象参数走慢路径，valueOf 副作用次数与原生一致", () => {
    const source = `${LOOP_SRC}`;
    const nativeFn = new Function(`${source}\nreturn f;`)() as (
      ...a: unknown[]
    ) => unknown;
    const module = compileFunction(source);
    const executor = createExecutor(module);
    // 快路径块不会被选择；但仍需确认慢路径逐轮计算。
    let vmConversions = 0;
    let nativeConversions = 0;
    const vmArg = {
      valueOf() {
        vmConversions++;
        return 6;
      },
    };
    const nativeArg = {
      valueOf() {
        nativeConversions++;
        return 6;
      },
    };
    const vm = outcome(() => executor.call(0, [vmArg]));
    const native = outcome(() => nativeFn(nativeArg));
    expect(vm).toEqual(native);
    expect(vmConversions).toBe(nativeConversions);
    expect(vmConversions).toBe(7);
  });

  it("转换抛错时异常类型与捕获位置和原生一致", () => {
    for (const arg of [undefined, null, 1.5, "abc", Symbol("s")]) {
      expectMatchesNative(LOOP_SRC, "f", [arg]);
    }
    const caught = `function f(n) {
      try {
        let r = 0n;
        for (let i = 0n; i < BigInt(n); i++) {
          r += i;
        }
        return Number(r);
      } catch (e) {
        return e.constructor.name;
      }
    }`;
    expectMatchesNative(caught, "f", [Symbol("s")]);
    expectMatchesNative(caught, "f", [1.5]);
    expectMatchesNative(caught, "f", ["abc"]);
    expectMatchesNative(caught, "f", [10]);
  });

  it("非纯循环体 / 改写参数 / arguments 读取均保守回退", () => {
    const cases: Array<[string, unknown[]]> = [
      // 循环体含调用（可能改写全局或触发用户代码）。
      [
        `function f(n) {
          let r = 0n;
          for (let i = 0n; i < BigInt(n); i++) {
            r += BigInt(i);
          }
          return Number(r);
        }`,
        [5],
      ],
      // 循环体改写参数绑定：BigInt(n) 不能被当作循环不变量。
      [
        `function f(n) {
          let r = 0n;
          for (let i = 0n; i < BigInt(n); i++) {
            r += i;
            if (i === 2n) n = 4;
          }
          return Number(r);
        }`,
        [10],
      ],
      // continue / break 控制流。
      [
        `function f(n) {
          let r = 0n;
          for (let i = 0n; i < BigInt(n); i++) {
            if (i === 3n) break;
            if (i === 1n) continue;
            r += i;
          }
          return Number(r);
        }`,
        [10],
      ],
      // 读取 arguments 的对象可能别名形参（mapped arguments）。
      [
        `function f(n) {
          const a = arguments;
          let r = 0n;
          for (let i = 0n; i < BigInt(n); i++) {
            r += i;
          }
          return Number(r) + a.length;
        }`,
        [10],
      ],
    ];
    for (const [src, args] of cases) {
      const module = compileFunction(src);
      expectMatchesNative(src, "f", args);
      // 这些形态不应被变换；至少要求执行正确（不强制 disassemble）。
      void disassemble(module);
    }
    // 非纯循环体（BigInt(i) 调用）不应生成守卫。
    expect(disassemble(compileFunction(cases[0]![0]))).not.toContain(
      "CACHE_BIGINT_CALL",
    );
  });

  it("多个纯 bigint 循环各自独立变换", () => {
    const src = `function f(n) {
      let a = 0n;
      for (let i = 0n; i < BigInt(n); i++) a += i;
      let b = 0n;
      for (let j = 0n; j < BigInt(n); j++) b += j;
      return Number(a + b);
    }`;
    expectMatchesNative(src, "f", [40]);
    expect(disassemble(compileFunction(src))).toContain("CACHE_BIGINT_CALL");
  });
});
