/**
 * 循环体程序计划（LOOP_PLAN kind 7）与字符串累加特化。
 *
 * 覆盖：直线型循环体（算术 / 位运算 / 幂 / 字符串拼接 / 数组展开 / 多语句累加）
 * 与计数循环头、回边（`inc-cmp-*`、`inc-local`、纯程序步进、do-while）融合成
 * 单条计划指令；平坦帧与 Cell 帧、valueOf / 抛错 / BigInt / TDZ / const /
 * 迭代器篡改等边界语义与原生一致；字符串常量累加走 `repeat` 快路径。
 */
import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import {
  LOOP_PLAN_PROGRAM,
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";

import { expectVMMatchesNative } from "./helpers.js";

function planKinds(source: string, name = "f"): number[] {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const kinds: number[] = [];
  for (const value of module.constants) {
    if (typeof value !== "string" || !value.startsWith('{"k":')) continue;
    try {
      const parsed = JSON.parse(value) as { k?: unknown };
      if (typeof parsed.k === "number") kinds.push(parsed.k);
    } catch {
      // 非计划字符串
    }
  }
  return kinds;
}

describe("循环体程序计划生成", () => {
  it("直线型循环体融合为 LOOP_PLAN 程序计划", () => {
    const cases: Array<[string, string, unknown[]]> = [
      [
        "bitwiseOps",
        `function bitwiseOps(n) { let r = 0; for (let i = 0; i < n; i++) { r = ((r & i) | (i ^ 1)) >>> 1; r = r ^ (i & 3); } return r; }`,
        [50],
      ],
      [
        "exponentiation",
        `function exponentiation(n) { let r = 1; for (let i = 0; i < n; i++) { r = 2 ** i; } return r; }`,
        [10],
      ],
      [
        "templateLabels",
        `function templateLabels(n) { let out = ""; for (let i = 0; i < n; i++) { out += "item:" + i + ";"; } return out.length; }`,
        [6],
      ],
      [
        "objectSpread",
        `function objectSpread(n) { let s = 0; for (let i = 0; i < n; i++) { const obj = { ...{ a: i, b: i + 1 } }; s += obj.a + obj.b; } return s; }`,
        [10],
      ],
      [
        "arraySpread",
        `function arraySpread(n) { let s = 0; for (let i = 0; i < n; i++) { const arr = [...[i, i + 1, i + 2]]; s += arr[0] + arr[1] + arr[2]; } return s; }`,
        [10],
      ],
    ];
    for (const [name, source, args] of cases) {
      const { module } = compile(source, {
        functionName: name,
        sourceType: "script",
      });
      expect(planKinds(source, name)).toContain(LOOP_PLAN_PROGRAM);
      expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
      expectVMMatchesNative(source, name, args);
    }
  });

  it("<= / 递减 / 常量上界 / do-while / while / 步进程序都融合", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) { let s = 0; for (let i = 0; i <= n; i++) { s = s + i * 2; } return s; }`,
        [0, 5],
      ],
      [
        `function f(n) { let s = 0; for (let i = n; i > 0; i--) { s = s + i * 2; } return s; }`,
        [0, 5],
      ],
      [
        `function f() { let s = 0; for (let i = 0; i < 20; i++) { s = s + i * 2; } return s; }`,
        [],
      ],
      [
        `function f(n) { let s = 0; let t = 1; let i = 0; do { s = s + i; t = t * 2; i++; } while (i < n); return s + t; }`,
        [1, 5],
      ],
      [
        `function f(n) { let s = 0; let i = 0; while (i < n) { i++; s = s + i * 2; } return s; }`,
        [0, 5],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i += 2) { s = s + i * 2; } return s; }`,
        [0, 5],
      ],
      [
        `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) { s = s + i * 2; } return s; }`,
        [[1, 2, 3]],
      ],
      [
        `function f(n) { let s = 0; let t = 1; for (let i = 0; i < n; i++) { s = s + i; t = t * 2; } return s + t; }`,
        [0, 5],
      ],
    ];
    for (const [source, args] of cases) {
      expect(planKinds(source)).toContain(LOOP_PLAN_PROGRAM);
      for (const arg of args) expectVMMatchesNative(source, "f", [arg]);
    }
  });

  it("分支 / 属性写入 / 超大循环体不进入程序计划", () => {
    const sources = [
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i > 3) s += i; } return s; }`,
      `function f(o, n) { for (let i = 0; i < n; i++) { o.x = i; } return o.x; }`,
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) { ${Array.from({ length: 70 }, () => "s += i;").join(" ")} } return s; }`,
    ];
    for (const source of sources) {
      expect(planKinds(source)).not.toContain(LOOP_PLAN_PROGRAM);
    }
  });
});

describe("程序计划语义", () => {
  it("valueOf / 抛错 / 类型转换与原生一致（含中途异常时的部分状态）", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) { let r = 0; for (let i = 0; i < n; i++) { r = r + i; } return r; }`,
        ["5"],
      ],
      [
        `function f(n) { let r = 0; for (let i = 0; i < n; i++) { r = r + i; } return r; }`,
        [Number.NaN],
      ],
      [
        `function f(n) {
          let calls = 0;
          const obj = { valueOf() { calls++; return 2; } };
          let r = 0;
          for (let i = 0; i < n; i++) { r = r + obj; }
          return [r, calls];
        }`,
        [4],
      ],
      [
        `function f(n) {
          let calls = 0;
          const obj = { valueOf() { if (++calls === 2) throw new RangeError("boom"); return 1; } };
          let r = 0;
          try { for (let i = 0; i < n; i++) { r = r + obj; } } catch (e) { return [r, calls, e.constructor.name]; }
          return [r, calls];
        }`,
        [4],
      ],
      [
        `function f(n) { let r = 0n; for (let i = 0n; i < BigInt(n); i++) { r = r + i; } return Number(r); }`,
        [5],
      ],
      [
        `function f(n) { let out = 1; for (let i = 0; i < n; i++) { out += "x"; } return out; }`,
        [3],
      ],
      [
        `function f(n) { let out = ""; for (let i = 0; i < n; i++) { out += "item:" + i + ";"; } return out; }`,
        [3],
      ],
      [
        `function f(n) { let r = 0; for (let i = 0; i < n; i++) { r = ((r & i) | (i ^ 1)) >>> 1; r = r ^ (i & 3); } return r; }`,
        [50],
      ],
      [
        `function f(n) { let r = 1; for (let i = 0; i < n; i++) { r = 2 ** i; } return r; }`,
        [20],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("Cell 帧（闭包捕获）走程序计划且语义一致", () => {
    const source = `function f(n) {
      let s = 0;
      const g = () => s;
      for (let i = 0; i < n; i++) { s = s + ((i & 1) | 2); }
      return g() + s;
    }`;
    expect(planKinds(source)).toContain(LOOP_PLAN_PROGRAM);
    expectVMMatchesNative(source, "f", [10]);
  });

  it("TDZ / const 绑定在克隆与槽位复用时保持写保护", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) { if (n <= 0) return 1; const k = 2; return k * n + f(n - 1); }`,
        [5],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { const x = i * 2; s = s + x; } return s; }`,
        [5],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
    expectVMMatchesNative(
      `function f(n) { try { for (let i = 0; i < n; i++) { const x = y; let y = 1; s += x; } } catch (e) { return e.constructor.name; } let s = 0; return s; }`,
      "f",
      [3],
    );
  });

  it("常量池扰动、序列化往返后语义不变", () => {
    const source = `function f(n) { let out = ""; for (let i = 0; i < n; i++) { out += "item:" + i + ";"; } return out; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const permuted = permuteConstantPool(module, 23);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    expect(executeFunction(decoded, 0, { args: [4] })).toBe(
      "item:0;item:1;item:2;item:3;",
    );
    expectVMMatchesNative(source, "f", [4]);
  });
});

describe("字符串常量累加特化", () => {
  it("for / do-while / <= 边界与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }`,
        [0, 1, 5, -1, 2.5, "3", Number.NaN],
      ],
      [
        `function f(n) { let s = ""; for (let i = 0; i <= n; i++) s += "y"; return s; }`,
        [0, 2, -1],
      ],
      [
        `function f(n) { let s = ""; let i = 0; do { s += "ab"; i++; } while (i < n); return s; }`,
        [0, 1, 3],
      ],
      [
        `function f(n) { let s = ""; for (let i = 0; i < n; i++) s += ""; return s; }`,
        [3],
      ],
      [
        `function f(n) { let s = 1; for (let i = 0; i < n; i++) s += "x"; return s; }`,
        [0, 3],
      ],
    ];
    // 严格 `<` 的 for 循环走常量累加计划（kind 2），由 repeat 快路径执行。
    expect(planKinds(cases[0]![0])).toEqual([2]);
    for (const [source, argList] of cases) {
      expect(planKinds(source).length).toBeGreaterThan(0);
      for (const arg of argList) {
        expectVMMatchesNative(source, "f", [arg]);
      }
    }
  });
});
