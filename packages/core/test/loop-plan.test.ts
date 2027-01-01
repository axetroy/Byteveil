/**
 * 循环计划（LOOP_PLAN）：把简单计数循环整段编成常量池计划，运行时一次分发内
 * 在紧凑 JS 循环里跑完全部迭代。
 *
 * 覆盖：各类循环步的计划种类、平坦帧与 Cell 帧两条执行路径、序列化与常量池
 * 扰动往返、加载期预解码，以及非数值 / valueOf / getter / TDZ / const / BigInt /
 * 数组空洞等边界语义与原生逐项一致。
 */
import { describe, expect, it } from "vitest";

import {
  OP,
  compile,
  decode,
  disassemble,
  serialize,
  validateModule,
} from "@byteveil/core";
import {
  LOOP_PLAN_ACCUM_CONST,
  LOOP_PLAN_ACCUM_INDEX,
  LOOP_PLAN_ACCUM_LOCAL,
  LOOP_PLAN_ACCUM_LOCAL_ARITH,
  LOOP_PLAN_ACCUM_LOCAL_CONST,
  LOOP_PLAN_ACCUM_LOCAL_MUL_CONST,
  LOOP_PLAN_ARRAY_FOR_OF,
  LOOP_PLAN_ITERATOR_FOR_OF,
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";
import { Runtime } from "../src/runtime/vm/runtime.js";

import { expectVMMatchesNative, loopPlanKinds } from "./helpers.js";

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

/** 带空洞的数组（索引 1 为空位），用于验证 for-of 迭代空洞语义。 */
function holeyArray(): number[] {
  const array = new Array<number>(3);
  array[0] = 1;
  array[2] = 3;
  return array;
}

describe("循环计划生成", () => {
  it("for / do-while / 数组 for-of 都合并为单条 LOOP_PLAN", () => {
    const cases: Array<[string, number[]]> = [
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
        [LOOP_PLAN_ACCUM_LOCAL],
      ],
      [
        "function f(n) { let s = 0; let i = 0; do { s += i; i++; } while (i < n); return s; }",
        [LOOP_PLAN_ACCUM_LOCAL],
      ],
      [
        "function f(arr) { let s = 0; for (const x of arr) s += x; return s; }",
        [LOOP_PLAN_ARRAY_FOR_OF, LOOP_PLAN_ITERATOR_FOR_OF],
      ],
    ];
    for (const [source, kinds] of cases) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(irOps(source)).toContain("loop-plan");
      expect(loopPlanKinds(module)).toEqual(kinds);
      const used = collectUsedOpcodes(module);
      expect(used.has(OP.LOOP_PLAN)).toBe(true);
      expect(used.has(OP.ACCUM_LOCAL_LOOP_STEP_SHORT)).toBe(false);
      expect(used.has(OP.ARRAY_INDEX_ACCUM_LOOP_STEP)).toBe(false);
      expect(disassemble(module)).toContain("LOOP_PLAN");
    }
  });

  it("八种计划种类都能生成", () => {
    const cases: Array<[string, number[]]> = [
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
        [LOOP_PLAN_ACCUM_LOCAL],
      ],
      [
        "function f(a, b) { let s = 0; for (let i = 0; i < 100; i++) s += (a ?? b); return s; }",
        [LOOP_PLAN_ACCUM_LOCAL_CONST],
      ],
      [
        'function f(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }',
        [LOOP_PLAN_ACCUM_CONST],
      ],
      [
        "function f(n) { let s = 10; for (let i = 0; i < n; i++) s -= i; return s; }",
        [LOOP_PLAN_ACCUM_LOCAL_ARITH],
      ],
      [
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i * 2; return s; }",
        [LOOP_PLAN_ACCUM_LOCAL_MUL_CONST],
      ],
      [
        "function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }",
        [LOOP_PLAN_ACCUM_INDEX],
      ],
      [
        "function f(arr) { let s = 0; for (const x of arr) s += x; return s; }",
        [LOOP_PLAN_ARRAY_FOR_OF, LOOP_PLAN_ITERATOR_FOR_OF],
      ],
    ];
    for (const [source, kinds] of cases) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(loopPlanKinds(module)).toEqual(kinds);
    }
  });

  it("不满足形状或槽位重叠时保留原循环步", () => {
    const sources = [
      // 分支提前退出循环：存在跳到循环出口的边，不进入程序计划。
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i === 3) break; s += i; } return s; }",
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i === 3) return s; s += i; } return s; }",
      // 累加目标与索引同槽位：计划要求槽位互不重叠，回退原循环步。
      "function f(arr) { var i = 0; for (; i < arr.length; i++) i += arr[i]; return i; }",
    ];
    for (const source of sources) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(loopPlanKinds(module)).toEqual([]);
      expect(irOps(source)).not.toContain("loop-plan");
      expectVMMatchesNative(source, "f", [[1, 2, 3]]);
    }
  });
});

describe("循环计划语义", () => {
  it("平坦帧与 Cell 帧都走计划且结果一致", () => {
    const flat =
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }";
    const flatModule = compile(flat, {
      functionName: "f",
      sourceType: "script",
    }).module;
    expect(flatModule.functions[0]!.flags & 1024).toBe(1024);
    expect(collectUsedOpcodes(flatModule).has(OP.LOOP_PLAN)).toBe(true);

    // 闭包捕获累加目标 → 不是平坦帧，计划走 Cell 路径。
    const cell =
      "function f(n) { let s = 0; const g = () => s; for (let i = 0; i < n; i++) s += i; return g() + s; }";
    const cellModule = compile(cell, {
      functionName: "f",
      sourceType: "script",
    }).module;
    expect(cellModule.functions[0]!.flags & 1024).toBe(0);
    expect(collectUsedOpcodes(cellModule).has(OP.LOOP_PLAN)).toBe(true);
    expectVMMatchesNative(flat, "f", [10]);
    expectVMMatchesNative(cell, "f", [10]);
  });

  it("valueOf 改写索引 / 上界 / 累加值时顺序与原生一致", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f() {
          let i = 0;
          let s = { valueOf() { i = 3; return 2; } };
          let n = 6;
          for (; i < n; i++) s += i;
          return [String(s), i];
        }`,
        [],
      ],
      [
        `function f() {
          let i = 0;
          let n = 5;
          let s = { valueOf() { n = 2; return 0; } };
          for (; i < n; i++) s += i;
          return [String(s), i, n];
        }`,
        [],
      ],
      [
        `function f() {
          let i = 0;
          let s = 0;
          let first = { c: 0, valueOf() { if (this.c++ === 0) i = 4; return 1; } };
          for (; i < 10; i++) s += first;
          return [s, i];
        }`,
        [],
      ],
      [
        `function f(n) {
          let s = 0;
          let k = { valueOf() { n = 2; return 1; } };
          for (let i = 0; i < n; i++) s += i * k;
          return [s, n];
        }`,
        [8],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("字符串索引、BigInt、NaN 与负上界", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f() { let s = 0; for (let i = "0"; i < 4; i++) s += i; return [s, typeof i]; }`,
        [],
      ],
      [
        `function f(n) { let s = 0n; for (let i = 0n; i < n; i++) s += i; return String(s); }`,
        [5n],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`,
        [Number.NaN],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`,
        [-3],
      ],
      [
        `function f(n) { let s = 1; for (let i = 1; i < n; i++) s *= i; return s; }`,
        [6],
      ],
      [
        `function f(n) { let s = 100; for (let i = 1; i < n; i++) s /= i; return s; }`,
        [6],
      ],
      [
        `function f(n) { let s = 100; for (let i = 1; i < n; i++) s %= i; return s; }`,
        [6],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("const / TDZ / 写保护抛错时机一致", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(n) {
          let calls = 0;
          const c = { valueOf() { calls++; return 1; } };
          try { for (let i = 0; i < n; i++) c += i; }
          catch (e) { return [e.constructor.name, calls]; }
        }`,
        [3],
      ],
      [
        `function f(n) {
          const i = 0;
          let s = 0;
          try { for (; i < n; i++) s += i; }
          catch (e) { return e.constructor.name; }
        }`,
        [3],
      ],
      [
        `function f(n) {
          let s = 0;
          try { for (let i = 0; i < n; i++) s += t; }
          catch (e) { return e.constructor.name; }
          let t = 1;
        }`,
        [2],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("数组 getter / 空洞 / 字符串元素 / 迭代中增长", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f() {
          let s = 0;
          const a = [1, 2, 3];
          for (let i = 0; i < a.length; i++) s += a[i];
          return s;
        }`,
        [],
      ],
      [
        `function f() {
          let i = 0;
          let s = 0;
          const arr = {
            length: 4,
            get 0() { i = 2; return 5; },
            get 1() { return 1; },
            get 2() { return 7; },
            get 3() { return 9; },
          };
          for (; i < arr.length; i++) s += arr[i];
          return [s, i];
        }`,
        [],
      ],
      [
        `function f() {
          const a = [1, 2];
          let s = { valueOf() { if (a.length < 4) a.push(3); return 0; } };
          for (const x of a) s += x;
          return [String(s), a.length];
        }`,
        [],
      ],
      [
        `function f(a) { let s = 0; for (const x of a) s += x; return s; }`,
        [holeyArray()],
      ],
      [
        `function f(a) { let s = 0; for (const x of a) s += x; return s; }`,
        [["a", "b"]],
      ],
      [
        `function f(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s; }`,
        [["1", "2", "3"]],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("累加目标与首个操作数重叠的循环同样正确", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(n) { let s = 1; for (let i = 0; i < n; i++) s += s; return s; }`,
        [8],
      ],
      [
        `function f(n) { let s = 0; let i = 0; for (; i < n; i++) s += i; return [s, i]; }`,
        [8],
      ],
      [
        `function f(n) { let s = 1; for (let i = 0; i < n; i++) s += s * i; return s; }`,
        [4],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("常量池扰动、序列化与预解码往返后语义不变", () => {
    const source =
      'function f(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }';
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const permuted = permuteConstantPool(module, 29);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    expect(collectUsedOpcodes(decoded).has(OP.LOOP_PLAN)).toBe(true);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const args = [5];
    const expected = "xxxxx";
    expect(executeFunction(decoded, 0, { args })).toBe(expected);
    expect(executeFunction(predecoded, 0, { args })).toBe(expected);
    expectVMMatchesNative(source, "f", args);
  });

  it("Runtime 构造时预解码循环计划", () => {
    const { module } = compile(
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
      { sourceType: "script" },
    );
    const runtime = new Runtime(
      predecodeModule(decode(serialize(module))),
      globalThis,
      {},
    );
    expect(Object.keys(runtime.loopPlans).length).toBeGreaterThan(0);
    expect(runtime.callSync(0, undefined, undefined, [10])).toBe(45);
  });
});
