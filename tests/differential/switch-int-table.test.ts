/**
 * 差分：连续整数 case 的 switch 跳转表（SWITCH_INT_TABLE）。
 *
 * 编译期把唯一且连续的整数 case 编成一次范围检查 + 目标表；非连续、重复、
 * 非数字字面量等形态回退原有线性比较链。这里核对严格相等（-0 / NaN / bigint /
 * 字符串 / 浮点）、default、case 穿透与序列化 / 预解码路径。
 */
import { describe, expect, it } from "vitest";

import { compile, decode, disassemble, serialize } from "@byteveil/core";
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
): void {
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
  const decoded = decode(serialize(module));
  expect(outcome(() => executeFunction(decoded, 0, { args }))).toEqual(native);
}

describe("差分：switch 整数跳转表", () => {
  it("连续整数 case 发射 SWITCH_INT_TABLE", () => {
    const src = `function f(x) { switch (x) { case 0: return "a"; case 1: return "b"; case 2: return "c"; case 3: return "d"; default: return "z"; } }`;
    const { module } = compile(src, { functionName: "f" });
    expect(disassemble(module)).toContain("SWITCH_INT_TABLE");
    for (const v of [
      0,
      1,
      2,
      3,
      4,
      -1,
      1.5,
      -0,
      NaN,
      "1",
      1n,
      null,
      undefined,
    ]) {
      expectMatchesNative(src, "f", [v]);
    }
  });

  it("非连续 / 重复 / 负起点 / 字符串 case 回退线性比较链", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        "function f(x) { switch (x) { case 1: return 1; case 3: return 3; case 5: return 5; default: return 0; } }",
        [3],
      ],
      [
        "function f(x) { switch (x) { case 2: return 2; case 3: return 3; case 4: return 4; default: return 0; } }",
        [2],
      ],
      [
        "function f(x) { switch (x) { case -2: return 'a'; case -1: return 'b'; case 0: return 'c'; case 1: return 'd'; default: return 'z'; } }",
        [-1],
      ],
      [
        "function f(x) { switch (x) { case 1: return 1; case 1.5: return 1.5; case 2: return 2; default: return 0; } }",
        [1.5],
      ],
      [
        "function f(x) { switch (x) { case 'a': return 1; case 'b': return 2; case 'c': return 3; default: return 0; } }",
        ["b"],
      ],
      [
        "function f(x) { switch (x) { case 1: case 2: return 'low'; case 3: return 'high'; default: return 'other'; } }",
        [2],
      ],
    ];
    for (const [src, args] of cases) expectMatchesNative(src, "f", args);
  });

  it("嵌套在循环、函数与异常处理器中的跳转表与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) { let acc = 0; for (let i = 0; i < n; i++) { switch (i % 5) { case 0: acc += 1; break; case 1: acc += 2; break; case 2: acc += 3; break; case 3: acc += 5; break; default: acc += 8; } } return acc; }`,
        [200],
      ],
      [
        `function f(x) { try { switch (x) { case 10: throw new Error("ten"); case 11: return 11; case 12: return 12; case 13: return 13; default: return -1; } } catch (e) { return e.message; } }`,
        [10],
      ],
      [
        `function f(x) { const g = (y) => { switch (y) { case 5: return 50; case 6: return 60; case 7: return 70; default: return 0; } }; return g(x) + x; }`,
        [6],
      ],
    ];
    for (const [src, args] of cases) expectMatchesNative(src, "f", args);
  });
});
