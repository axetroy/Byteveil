/**
 * 差分：真实 npm 包回归测试暴露的语义边界。
 *
 * 这些用例来自真实社区包中的代码形态：
 * - 嵌套对象字面量里的 `__proto__: null` 不得污染操作数栈，避免外层对象/数组错位；
 * - 对象剩余解构排除名超过 4 个时，内部排除集合不能把裸数组当可迭代对象；
 * - 被排除属性不应触发额外的 getter 求值。
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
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

describe("差分：真实 npm 包回归", () => {
  it("嵌套 __proto__ 对象字面量不污染栈，方法可正常调用", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        "function f(metadata) { const helpers = { supportsPKCE: { __proto__: null, value(method = 'S256') { return metadata?.supported?.includes(method) === true; } } }; return [Object.getPrototypeOf(helpers.supportsPKCE) === null, helpers.supportsPKCE.value('S256'), helpers.supportsPKCE.value('plain')]; }",
        [{ supported: ["S256"] }],
      ],
      [
        "function f() { const o = { nested: { __proto__: null, m() { return 3; } }, next: 4 }; return [Object.getPrototypeOf(o.nested) === null, o.nested.m(), o.next]; }",
        [],
      ],
      [
        "function f() { const o = { a: 1, __proto__: null, b: 2 }; return [Object.getPrototypeOf(o) === null, o.a, o.b]; }",
        [],
      ],
      [
        "function f() { const o = { __proto__: null, m() { return 5; } }; return [Object.getPrototypeOf(o) === null, o.m()]; }",
        [],
      ],
    ];
    for (const [src, args] of cases) expectMatchesNative(src, "f", args);
  });

  it("对象剩余解构排除名超过 4 个时正确构造剩余对象", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        "function f(o) { const { a, b, c, d, e, ...rest } = o; return [Object.keys(rest).join(','), rest.x, rest.y, Object.getPrototypeOf(rest) === Object.prototype]; }",
        [{ a: 1, b: 2, c: 3, d: 4, e: 5, x: 6, y: 7 }],
      ],
      [
        "function f(o) { const { a, b, c, d, e, ...rest } = o; return rest; }",
        [null],
      ],
      [
        "function f(o) { const { a, b, c, d, e, ...rest } = o; return rest; }",
        [undefined],
      ],
    ];
    for (const [src, args] of cases) expectMatchesNative(src, "f", args);
  });

  it("剩余解构排除属性不触发额外 getter 读取", () => {
    const src =
      "function f() { const log = []; const o = { get a() { log.push('a'); return 1; }, b: 2, c: 3, d: 4, e: 5, f: 6 }; const { a, b, c, d, e, ...rest } = o; return [log.join(','), rest.f, Object.keys(rest).join(',')]; }";
    expect(expectMatchesNative(src, "f", [])).toEqual({
      value: ["a", 6, "f"],
    });
  });
});
