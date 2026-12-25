/**
 * 差分：RETURN_CONST / RETURN_LOCAL / LOAD_LOCAL_*_CONST 融合与平坦帧兼容。
 *
 * 锁定：
 * - 普通函数返回局部 / 常量、以及局部与常量的算术融合结果与原生一致；
 * - 类构造器不参与返回融合，基类 / 派生类构造器的返回替换与抛错语义不变；
 * - TDZ 读取经由 RETURN_LOCAL 仍抛 ReferenceError。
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

describe("差分：返回与局部常量算术融合", () => {
  it("普通函数返回局部 / 常量与原生一致（覆盖 tdzFree / flat）", () => {
    expect(
      expectMatchesNative("function f(a) { return a; }", "f", [9]),
    ).toEqual({ value: 9 });
    expect(expectMatchesNative("function f() { return 42; }", "f", [])).toEqual(
      {
        value: 42,
      },
    );
    expect(
      expectMatchesNative("function f() { var x = 3; return x; }", "f", []),
    ).toEqual({ value: 3 });
    expect(
      expectMatchesNative("function f() { let x = 4; return x; }", "f", []),
    ).toEqual({ value: 4 });
    expect(
      expectMatchesNative("function f() { const x = 5; return x; }", "f", []),
    ).toEqual({ value: 5 });
  });

  it("局部与常量算术融合结果与原生一致", () => {
    const expected: Record<string, number> = {
      "+": 14,
      "-": 8,
      "*": 33,
      "/": 11 / 3,
      "%": 11 % 3,
    };
    for (const op of Object.keys(expected)) {
      const src = `function f(a) { return a ${op} 3; }`;
      expect(expectMatchesNative(src, "f", [11])).toEqual({
        value: expected[op],
      });
    }
    // 字符串拼接、BigInt 走同一运算符语义。
    expect(
      expectMatchesNative(`function f(a) { return a + 1; }`, "f", ["x"]),
    ).toEqual({ value: "x1" });
    expect(
      expectMatchesNative(`function f(a) { return a - 1n; }`, "f", [10n]),
    ).toEqual({ value: 9n });
  });

  it("构造器返回语义：普通函数与类构造器与原生一致", () => {
    const cases: string[] = [
      `function f() { function C() { this.x = 1; return 5; } return new C().x; }`,
      `function f() { function C() { this.x = 1; return { y: 2 }; } return new C().y; }`,
      `function f() { class A { constructor() { this.x = 1; return 5; } } return new A().x; }`,
      `function f() { class A { constructor() { return { y: 2 }; } } return new A().y; }`,
      `function f() { class A {} class B extends A { constructor() { super(); return { z: 3 }; } } return new B().z; }`,
      `function f() { class A {} class B extends A { constructor() { super(); } } return new B() instanceof B; }`,
      `function f() {
  class A {}
  class B extends A { constructor() { super(); return 1; } }
  try { new B(); return "no-throw"; } catch (e) { return e.name; }
}`,
      `function f() {
  class A {}
  class B extends A { constructor() { super(); return null; } }
  try { new B(); return "no-throw"; } catch (e) { return e.name; }
}`,
    ];
    for (const src of cases) {
      expectMatchesNative(src);
    }
  });

  it("TDZ 读取经 RETURN_LOCAL 仍抛 ReferenceError", () => {
    expect(
      expectMatchesNative("function f() { return x; let x = 1; }"),
    ).toEqual({ error: "ReferenceError" });
    expect(
      expectMatchesNative("function f() { let x = x; return x; }"),
    ).toEqual({ error: "ReferenceError" });
  });

  it("平坦帧函数返回局部 / 常量结果与原生一致", () => {
    expect(
      expectMatchesNative(
        "function f(n) { if (n <= 0) return 0; return 1 + f(n - 1); }",
        "f",
        [5],
      ),
    ).toEqual({ value: 5 });
    expect(
      expectMatchesNative(
        "function f(x) { if (x < 0) return -x; return x; }",
        "f",
        [-7],
      ),
    ).toEqual({ value: 7 });
    expect(
      expectMatchesNative(
        "function f(a, b) { return a && b || !(a === b); }",
        "f",
        [true, false],
      ),
    ).toEqual({ value: true });
  });
});
