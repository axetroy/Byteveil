/**
 * 差分：中端常量传播 / 常量 switch 折叠与保护标记省略。
 *
 * 验证编译期优化不改变可观察行为：
 * - 复合赋值 / 自增结果参与常量折叠后，返回值、异常与副作用顺序与原生一致；
 * - 常量判别值的 switch 跳转表折叠为直接跳转后，命中 / default / 类型边界正确；
 * - 已证明 constFree + tdzFree 的函数不再发射 mark-tdz / mark-const，受保护形态照旧。
 */
import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";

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
): Outcome {
  const nativeFn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  const native = outcome(() => nativeFn(...args));
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const vm = outcome(() => executeFunction(module, 0, { args }));
  expect(vm).toEqual(native);
  return vm;
}

describe("差分：AOT 常量折叠与保护标记省略", () => {
  it("复合赋值 / 自增折叠后与原生结果和副作用一致", () => {
    const cases: Array<[string, unknown[]]> = [
      ["function f() { let x = 1; x += 2; return x * x; }", []],
      ["function f() { let x = 6; x &= 3; return x * x; }", []],
      ["function f() { let x = 1; x++; return x * x; }", []],
      ["function f() { let x = 2n; x++; return x * x; }", []],
      ["function f() { let x = '5'; x++; return x * 2; }", []],
      [
        "function f(log) { const o = { valueOf() { log.push('v'); return 2; } }; let x = 1; x += o; return x; }",
        [[]],
      ],
      [
        "function f() { let a = 1; a += 2; let b = a * a; b += 1; return b * b; }",
        [],
      ],
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) { s += 1; } return s; }",
        [5],
      ],
    ];
    for (const [source, args] of cases) {
      expectMatchesNative(source, "f", args);
    }
    // 副作用顺序保持不变：valueOf 只调用一次。
    const src =
      "function f(log) { const o = { valueOf() { log.push('v'); return 2; } }; let x = 1; x += o; return x; }";
    const nativeLog: string[] = [];
    const vmLog: string[] = [];
    const nativeFn = new Function(`${src}\nreturn f;`)() as (
      ...a: unknown[]
    ) => unknown;
    expect(nativeFn(nativeLog)).toBe(3);
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    expect(executeFunction(module, 0, { args: [vmLog] })).toBe(3);
    expect(vmLog).toEqual(nativeLog);
    expect(vmLog).toEqual(["v"]);
  });

  it("复合赋值对 const 仍抛 TypeError，不因传播改变时机", () => {
    for (const source of [
      "function f() { const c = 1; c += 2; return c; }",
      "function f() { const c = 1; c++; return c; }",
      "function f() { const c = 1; c &= 3; return c; }",
    ]) {
      expect(expectMatchesNative(source)).toEqual({ error: "TypeError" });
    }
  });

  it("常量判别值的 switch 与原生一致，且跳转表被折叠掉", () => {
    const switchSource = (literal: string) => `function f() {
      const K = ${literal};
      let r = "default";
      switch (K) {
        case 0: r = "zero"; break;
        case 1: r = "one"; break;
        case 2: r = "two"; break;
        case 3: r = "three"; break;
      }
      return r;
    }`;
    for (const literal of [
      "0",
      "-0",
      "2",
      "3",
      '"2"',
      "2.5",
      "-1",
      "9",
      "0 / 0",
    ]) {
      const source = switchSource(literal);
      expectMatchesNative(source);
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(disassemble(module), literal).not.toContain("SWITCH_INT_TABLE");
    }
  });

  it("已证明无保护的函数不发射 mark-tdz / mark-const，受保护函数照旧", () => {
    const flatSources = [
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
      "function f(n) { const x = n * 2; return x + 1; }",
      "function f(n) { let s = 0; switch (n) { case 1: { let x = 2; s += x; break; } default: { let y = 3; s += y; } } return s; }",
      "function f(n) { let s = 0; try { for (let i = 0; i < n; i++) s += i; } catch (e) { return -1; } return s; }",
    ];
    for (const source of flatSources) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(module.functions[0]!.flags & 768, source).toBe(768);
      const text = disassemble(module);
      expect(text, source).not.toContain("MARK_TEMPORAL_DEAD_ZONE");
      expect(text, source).not.toContain("MARK_CONSTANT_BINDING");
    }
    // 受保护形态保留标记且语义不变：TDZ 读与 const 写仍抛对应错误。
    const protectedSources = [
      "function f() { return x; let x = 1; }",
      "function f() { const c = 1; c = 2; return c; }",
      "function f() { let x = 1; return () => x; }",
    ];
    for (const source of protectedSources) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(module.functions[0]!.flags & 768, source).not.toBe(768);
      const text = disassemble(module);
      expect(text, source).toMatch(
        /MARK_TEMPORAL_DEAD_ZONE|MARK_CONSTANT_BINDING/,
      );
      if (!source.includes("() =>")) {
        expectMatchesNative(source, "f", [3]);
      }
    }
  });
});
