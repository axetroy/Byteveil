/**
 * 差分：无接收者调用融合（CALL_UNDEF）。
 *
 * 锁定：`f(...)` 这类无接收者调用不再经过 PUSH_UNDEFINED，thisArg 恒为
 * undefined，与原生语义一致；成员调用仍保留接收者。覆盖严格 / 非严格 this、
 * 递归、生成器 / 异步（若支持）、宿主函数与参数展开。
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

describe("差分：无接收者调用融合", () => {
  it("非严格函数内无接收者调用的 this 仍是全局对象", () => {
    expect(
      expectMatchesNative(
        `function f() {
  function g() { return this === globalThis; }
  return g();
}`,
      ),
    ).toEqual({ value: true });
  });

  it("严格函数内无接收者调用的 this 为 undefined", () => {
    expect(
      expectMatchesNative(
        `function f() {
  "use strict";
  function g() { return this; }
  return g();
}`,
      ),
    ).toEqual({ value: undefined });
  });

  it("成员调用保留接收者", () => {
    expect(
      expectMatchesNative(
        `function f() {
  const o = { x: 7, m() { return this.x; } };
  return o.m();
}`,
      ),
    ).toEqual({ value: 7 });
    expect(
      expectMatchesNative(
        `function f() {
  const o = { x: 8, m(y) { return this.x + y; } };
  const k = "m";
  return o[k](1);
}`,
      ),
    ).toEqual({ value: 9 });
  });

  it("递归与多参数调用结果与原生一致", () => {
    expect(
      expectMatchesNative(
        `function f(n) { if (n <= 1) return n; return f(n - 1) + f(n - 2); }`,
        "f",
        [8],
      ),
    ).toEqual({ value: 21 });
    expect(
      expectMatchesNative(
        `function f(a, b, c) {
  function add(x, y, z) { return x * 100 + y * 10 + z; }
  return add(c, b, a);
}`,
        "f",
        [1, 2, 3],
      ),
    ).toEqual({ value: 321 });
  });

  it("宿主函数调用与参数展开保持语义", () => {
    expect(
      expectMatchesNative(`function f() { return Math.max(1, 5, 3); }`),
    ).toEqual({ value: 5 });
    expect(
      expectMatchesNative(
        `function f(arr) {
  function sum(a, b, c) { return a + b + c; }
  return sum(...arr);
}`,
        "f",
        [[1, 2, 3]],
      ),
    ).toEqual({ value: 6 });
  });

  it("非可调用目标仍抛 TypeError", () => {
    expect(
      expectMatchesNative(`function f() { const x = 1; return x(); }`),
    ).toEqual({ error: "TypeError" });
  });

  it("反汇编确认无接收者调用发射 CALL_UNDEF", () => {
    const { module } = compile(`function f(g) { return g(1); }`, {
      functionName: "f",
      sourceType: "script",
    });
    // 无接收者调用应发射 CALL_UNDEF；栈上不再出现 PUSH_UNDEFINED。
    const text = disassemble(module);
    expect(text).toContain("CALL_UNDEF");
    expect(text).not.toContain("PUSH_UNDEFINED");

    // 入口名自递归调用专化为 CALL_SELF，同样不需要 PUSH_UNDEFINED。
    const recursive = compile(
      `function f(n) { if (n <= 0) return 0; return f(n - 1) + 1; }`,
      { functionName: "f", sourceType: "script" },
    );
    const recursiveText = disassemble(recursive.module);
    expect(recursiveText).toContain("CALL_SELF");
    expect(recursiveText).not.toContain("PUSH_UNDEFINED");
  });
});
