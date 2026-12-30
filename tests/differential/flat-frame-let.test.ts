/**
 * 差分：带 let / const 的平坦帧函数（must-initialized 证明后）。
 *
 * 编译期证明词法绑定在读写前均已初始化且 const 只在声明处写入后，函数进入
 * 平坦帧（裸值数组）与 PLAIN 指令路径。这里验证：
 * - 常见 let 循环形态确实进入平坦帧，且结果与原生一致；
 * - 仍有 TDZ / 刷新绑定 / 异常处理器 / 闭包等形态时保持受保护路径且语义一致；
 * - 依赖常量的平坦帧指令在常量池重排后仍然正确。
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { executeFunction, permuteConstantPool } from "@byteveil/core/advanced";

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

function nativeOutcome(
  source: string,
  name: string,
  args: unknown[] = [],
): Outcome {
  const fn = new Function(`${source}\nreturn ${name};`)() as (
    ...a: unknown[]
  ) => unknown;
  return outcome(() => fn(...args));
}

function vmOutcome(
  source: string,
  name: string,
  args: unknown[] = [],
  moduleFrom?: ReturnType<typeof compile>["module"],
): Outcome {
  const module =
    moduleFrom ??
    compile(source, {
      functionName: name,
      sourceType: "script",
    }).module;
  return outcome(() => executeFunction(module, 0, { args }));
}

function expectMatchesNative(
  source: string,
  name = "f",
  args: unknown[] = [],
): Outcome {
  const native = nativeOutcome(source, name, args);
  const vm = vmOutcome(source, name, args);
  expect(vm).toEqual(native);
  return vm;
}

const isFlat = (flags: number): boolean => (flags & 1024) !== 0;

describe("差分：let / const 平坦帧", () => {
  it("常见 let / const 循环进入平坦帧并与原生一致", () => {
    const cases: Array<[string, string, unknown[], Outcome]> = [
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
        "f",
        [100],
        { value: 4950 },
      ],
      [
        "function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }",
        "f",
        [[1, 2, 3, 4]],
        { value: 10 },
      ],
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) s += i * j; return s; }",
        "f",
        [5],
        { value: 100 },
      ],
      [
        'function f(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }',
        "f",
        [4],
        { value: "xxxx" },
      ],
      [
        "function f(n) { let r = 1; for (let i = 0; i < n; i++) { r = (r ^ i) & 255 | 7; } return r; }",
        "f",
        [9],
        { value: 15 },
      ],
      [
        "function f(n) { let r = 1; for (let i = 0; i < n; i++) r = (r * 2) % 1000; return r; }",
        "f",
        [8],
        { value: 256 },
      ],
      [
        "function f(n) { let i = 0, s = 0; do { s += i; i++; } while (i < n); return s; }",
        "f",
        [10],
        { value: 45 },
      ],
      [
        "function f(n) { let s = 0; switch (n) { case 1: { let x = 2; s += x; break; } default: { let y = 3; s += y; } } return s; }",
        "f",
        [1],
        { value: 2 },
      ],
      [
        "function f(o) { const x = o.prop; return x + o.other; }",
        "f",
        [{ prop: 2, other: 3 }],
        { value: 5 },
      ],
      [
        "function f(n) { let x = 0; for (let i = 0; i < n; i++) { const y = i * 2; x += y; } return x; }",
        "f",
        [5],
        { value: 20 },
      ],
      [
        "function f(n) { let s = 0n; for (let i = 0n; i < n; i++) s += i; return String(s); }",
        "f",
        [5n],
        { value: "10" },
      ],
    ];
    for (const [src, name, args, expected] of cases) {
      expect(expectMatchesNative(src, name, args)).toEqual(expected);
      const { module } = compile(src, {
        functionName: name,
        sourceType: "script",
      });
      expect(isFlat(module.functions[0]!.flags)).toBe(true);
    }
  });

  it("属性读取（getter）副作用与原生求值顺序一致", () => {
    const src = [
      "function f(log) {",
      "  const o = {",
      "    get a() { log.push('a'); return 2; },",
      "    get b() { log.push('b'); return 3; }",
      "  };",
      "  let s = 0;",
      "  for (let i = 0; i < 2; i++) s += o.a + o.b;",
      "  return s;",
      "}",
    ].join("\n");
    const vmLog: string[] = [];
    const nativeLog: string[] = [];
    const vm = vmOutcome(src, "f", [vmLog]);
    const native = outcome(() => {
      const fn = new Function(`${src}\nreturn f;`)();
      return fn(nativeLog);
    });
    expect(vm).toEqual(native);
    expect(vmLog).toEqual(nativeLog);
    expect(vmLog).toEqual(["a", "b", "a", "b"]);
  });

  it("需要刷新绑定的形态保持非平坦且语义一致", () => {
    const guarded: Array<[string, unknown[]]> = [
      [
        "function f(n) { const a = []; for (let i = 0; i < n; i++) a.push(() => i); return a.map((g) => g()).join(','); }",
        [4],
      ],
      ["function f(a, b) { let x = a; [x] = [b]; return x + 1; }", [1, 7]],
      [
        "function f(n) { let s = 0; let i = 0; while (i < n) { i++; if (i === 3) continue; if (i === 8) break; s += i; } return s; }",
        [20],
      ],
    ];
    for (const [src, args] of guarded) {
      expectMatchesNative(src, "f", args);
      const { module } = compile(src, {
        functionName: "f",
        sourceType: "script",
      });
      // while 中 `i++` 形态由 PLAIN_INCREMENT_LOCAL 支持平坦帧，其余保持受保护路径。
      expect(isFlat(module.functions[0]!.flags), src).toBe(
        src.includes("while (i < n)"),
      );
    }
  });

  it("可证明的 try/catch/finally 不再被保护检查挡住", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        "function f(n) { let s = 0; try { for (let i = 0; i < n; i++) s += i; } catch (e) { return -1; } return s; }",
        [5],
      ],
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) { try { s += i; } finally { s += 0; } } return s; }",
        [5],
      ],
    ];
    for (const [src, args] of cases) {
      expectMatchesNative(src, "f", args);
      const { module } = compile(src, {
        functionName: "f",
        sourceType: "script",
      });
      expect(module.functions[0]!.flags & 768, src).toBe(768);
    }
  });

  it("平坦帧 i++ / i-- 与 BigInt 及数值转换语义一致", () => {
    for (const src of [
      "function f(n) { let s = 0; for (let i = n; i > 0; i--) s += i; return s; }",
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
      "function f(n) { let x = n; x++; x--; return x; }",
    ]) {
      expectMatchesNative(src, "f", [5]);
      expectMatchesNative(src, "f", [5n]);
      expectMatchesNative(src, "f", ["3"]);
    }
  });

  it("仍有 TDZ 读取 / const 重赋值风险时照常抛错", () => {
    const cases: string[] = [
      "function f() { return x; let x = 1; }",
      "function f() { let x = x; return x; }",
      "function f() { const c = 1; c = 2; return c; }",
      "function f() { const c = 1; c += 2; return c; }",
      "function f() { const c = 1; c++; return c; }",
      "function f(o) { const c = 1; c += o.k; return c; }",
      "function f() { let s = 0; for (let i = 0; i < 3; i++) { const c = i; c = 9; s += c; } return s; }",
    ];
    for (const src of cases) {
      expectMatchesNative(src, "f", [{ k: 1 }]).error?.endsWith("Error");
    }
    expect(
      expectMatchesNative("function f() { return x; let x = 1; }", "f"),
    ).toEqual({ error: "ReferenceError" });
    expect(
      expectMatchesNative(
        "function f() { const c = 1; c = 2; return c; }",
        "f",
      ),
    ).toEqual({ error: "TypeError" });
  });

  it("常量池重排后平坦帧指令仍读取正确常量", () => {
    const cases: Array<[string, string, unknown[]]> = [
      [
        "function f(o) { const x = o.prop; return x + o.other; }",
        "f",
        [{ prop: 2, other: 3 }],
      ],
      [
        "function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i] * 2; return s; }",
        "f",
        [[1, 2, 3]],
      ],
      [
        'function f(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }',
        "f",
        [3],
      ],
    ];
    for (const [src, name, args] of cases) {
      const { module } = compile(src, {
        functionName: name,
        sourceType: "script",
      });
      const permuted = permuteConstantPool(module, 7);
      expect(vmOutcome(src, name, args, permuted)).toEqual(
        nativeOutcome(src, name, args),
      );
    }
  });
});
