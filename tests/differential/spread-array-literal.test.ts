/**
 * 差分：数组字面量展开编译期折叠（SPREAD_ARRAY_LITERAL）。
 *
 * `[...[a, b, c]]` 的结果数组从未逃逸，若内建数组迭代器未被篡改，展开等价于
 * 字面量数组本身；一旦 Array.prototype[Symbol.iterator] 被改写，必须回退宿主
 * 原生展开，保持可观察行为与原生 JS 一致。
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

function expectMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
  globalObject?: object,
): Outcome {
  const nativeFn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  const native = outcome(() => nativeFn(...args));
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const vm = outcome(() => executeFunction(module, 0, { args, globalObject }));
  expect(vm).toEqual(native);
  return vm;
}

describe("差分：数组字面量展开折叠", () => {
  it("局部非逃逸展开被标量替换为守卫，逃逸展开仍发射 SPREAD_ARRAY_LITERAL", () => {
    const src = `function f(n) { let s = 0; for (let i = 0; i < n; i++) { const a = [...[i, i + 1, i + 2]]; s += a[0] + a[1] + a[2]; } return s; }`;
    const { module } = compile(src, { functionName: "f" });
    const asm = disassemble(module);
    expect(asm).toContain("RESOLVE_ARRAY_SPREAD 3");
    expect(asm).not.toContain("SPREAD_ARRAY_LITERAL");
    expect(asm).not.toContain("SPREAD_TO_ARRAY");
    expect(module.functions[0]!.flags & 1024).not.toBe(0);
    expectMatchesNative(src, "f", [10]);
    const escaping = compile(`function f() { return [...[1, 2, 3]]; }`, {
      functionName: "f",
    });
    expect(disassemble(escaping.module)).toContain("SPREAD_ARRAY_LITERAL 3");
  });

  it("标量化后的局部展开同样在迭代器篡改时回退原生展开", () => {
    const src = `function f(n) { let s = 0; for (let i = 0; i < n; i++) { const a = [...[i, i + 1, i + 2]]; s += a[0] + a[1] + a[2]; } return s; }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    const executor = createExecutor(module);
    const nativeFn = new Function(`${src}\nreturn f;`)() as (
      n: number,
    ) => unknown;
    const original = Array.prototype[Symbol.iterator];
    const check = (label: string): void => {
      const vm = outcome(() => executor.call(0, [1]));
      const native = outcome(() => nativeFn(1));
      if (JSON.stringify(vm) !== JSON.stringify(native)) {
        throw new Error(
          `${label}: vm=${JSON.stringify(vm)} native=${JSON.stringify(native)}`,
        );
      }
    };
    try {
      Array.prototype[Symbol.iterator] = function* (this: number[]) {
        yield this.length;
        yield "tampered";
        return undefined;
      };
      check("generator tamper");
      Array.prototype[Symbol.iterator] = null as unknown as typeof original;
      check("null tamper");
    } finally {
      Array.prototype[Symbol.iterator] = original;
    }
  });

  it("展开数组的 .length 不折叠，迭代器篡改时长度与原生一致", () => {
    const src = `function f() { const a = [...[1, 2, 3]]; return a.length; }`;
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    const executor = createExecutor(module);
    const nativeFn = new Function(`${src}\nreturn f;`)() as () => unknown;
    const original = Array.prototype[Symbol.iterator];
    const check = (label: string): void => {
      const vm = outcome(() => executor.call(0, []));
      const native = outcome(() => nativeFn());
      if (JSON.stringify(vm) !== JSON.stringify(native)) {
        throw new Error(
          `${label}: vm=${JSON.stringify(vm)} native=${JSON.stringify(native)}`,
        );
      }
    };
    try {
      check("default");
      Array.prototype[Symbol.iterator] = function* (this: number[]) {
        yield this.length;
        yield "tampered";
        return undefined;
      };
      check("generator tamper");
    } finally {
      Array.prototype[Symbol.iterator] = original;
    }
  });

  it("基本展开 / 空数组 / 稀疏 / 嵌套 / 不同元素类型与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      ["function f() { return [...[1, 2, 3]]; }", []],
      ["function f() { return [...[]]; }", []],
      ["function f() { return [...[1, , 3]]; }", []],
      ["function f() { return [...[[1, 2], [3, 4]]]; }", []],
      ["function f() { return [...[1n, 2n, { a: 1 }]]; }", []],
      ["function f(a, b) { return [...[a, b, a + b]]; }", [2, "x"]],
      [
        "function f() { const log = []; const a = [...[log.push(1), log.push(2), log.push(3)]]; return [a, log]; }",
        [],
      ],
      [
        "function f() { const a = [...[1, 2]]; return [...[a, ...[3, 4]]]; }",
        [],
      ],
    ];
    for (const [src, args] of cases) expectMatchesNative(src, "f", args);
  });

  it("篡改 Array.prototype[Symbol.iterator] 时回退原生展开", () => {
    const src = `function f() { return [...[1, 2, 3]]; }`;
    // 编译器与序列化器都依赖数组迭代器，必须在篡改之前完成编译与执行器创建。
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    const executor = createExecutor(module);
    const nativeFn = new Function(`${src}\nreturn f;`)() as () => unknown;
    const original = Array.prototype[Symbol.iterator];
    // 断言本身也不能在篡改期间使用数组展开（vitest 内部依赖它）。
    const check = (label: string): void => {
      const vm = outcome(() => executor.call(0, []));
      const native = outcome(() => nativeFn());
      if (JSON.stringify(vm) !== JSON.stringify(native)) {
        throw new Error(
          `${label}: vm=${JSON.stringify(vm)} native=${JSON.stringify(native)}`,
        );
      }
    };
    try {
      Array.prototype[Symbol.iterator] = function* (this: number[]) {
        yield this.length;
        yield "tampered";
        return undefined;
      };
      check("generator tamper");
      Array.prototype[Symbol.iterator] = null as unknown as typeof original;
      check("null tamper");
    } finally {
      Array.prototype[Symbol.iterator] = original;
    }
  });
});
