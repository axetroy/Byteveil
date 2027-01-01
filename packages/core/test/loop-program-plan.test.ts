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

import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, native } from "./helpers.js";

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

  it("属性写入 / 调用 / 异常 / 超大循环体不进入程序计划", () => {
    const sources = [
      `function f(o, n) { for (let i = 0; i < n; i++) { o.x = i; } return o.x; }`,
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) { s += Math.abs(i); } return s; }`,
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i === 2) throw new Error("boom"); s += i; } return s; }`,
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) { ${Array.from({ length: 70 }, () => "s += i;").join(" ")} } return s; }`,
    ];
    for (const source of sources) {
      expect(planKinds(source)).not.toContain(LOOP_PLAN_PROGRAM);
    }
  });
});

describe("程序计划条件分支", () => {
  it("循环体内的 if / else / continue / nested if 融合为程序计划", () => {
    const cases: Array<[string, string, unknown[][]]> = [
      [
        "guard",
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i > 3) s += i; } return s; }`,
        [[0], [1], [10]],
      ],
      [
        "ifElse",
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i > 3) s += i; else s -= 1; } return s; }`,
        [[0], [4], [10]],
      ],
      [
        "elseIf",
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i % 2 === 0) s += 1; else if (i % 3 === 0) s += 2; else s += 3; } return s; }`,
        [[0], [20]],
      ],
      [
        "continue",
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i < 2) continue; s += i; } return s; }`,
        [[0], [10]],
      ],
      [
        "max",
        `function f(n) { let max = 0; for (let i = 0; i < n; i++) { if (i * 2 > max) max = i * 2; } return max; }`,
        [[0], [10]],
      ],
      [
        "arrIf",
        `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) { if (arr[i] > 0) s += arr[i]; } return s; }`,
        [[[-1, 2, -3, 4]], [[]]],
      ],
      [
        "arrMax",
        `function f(arr) { let max = 0; for (let i = 0; i < arr.length; i++) { if (arr[i] > max) max = arr[i]; } return max; }`,
        [[[3, -1, 7, 2]], [[]]],
      ],
      [
        "nestedIf",
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i > 2) { if (i % 2 === 0) s += i; else s -= i; } } return s; }`,
        [[0], [12]],
      ],
      [
        "propChain",
        `function f(o, n) { let s = 0; for (let i = 0; i < n; i++) { if (o.a.b > i) s += o.a.b; } return s; }`,
        [
          [{ a: { b: 3 } }, 5],
          [{ a: { b: 0 } }, 3],
        ],
      ],
      [
        "whileBranch",
        `function f(n) { let s = 0; let i = 0; while (i < n) { if (i > 2) s += i; i++; } return s; }`,
        [[0], [8]],
      ],
      [
        "stepProgram",
        `function f(n) { let s = 0; for (let i = 0; i < n; i += 2) { if (i > 1) s += i; } return s; }`,
        [[0], [9]],
      ],
    ];
    for (const [name, source, argsList] of cases) {
      expect(planKinds(source), name).toContain(LOOP_PLAN_PROGRAM);
      for (const args of argsList) expectVMMatchesNative(source, "f", args);
    }
  });

  it("条件分支的副作用、抛错时机与保护检查与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        // getter 次数与返回值为可观察副作用（对象在函数内创建，避免两次执行共享状态）。
        `function f(n) { let calls = 0; const o = { get x() { calls++; return calls; } }; let s = 0; for (let i = 0; i < n; i++) { if (o.x > i) s += o.x; } return [s, calls]; }`,
        [5],
      ],
      [
        // 索引 getter 在条件处抛错：部分累加状态与异常类型一致。
        `function f(arr, n) { let s = 0; try { for (let i = 0; i < n; i++) { if (arr[i] > 0) s += arr[i]; } } catch (e) { return [s, e.constructor.name, e.message]; } return s; }`,
        [
          {
            length: 4,
            get 0() {
              return 2;
            },
            get 1() {
              throw new RangeError("bad-index");
            },
            get 2() {
              return 3;
            },
          },
          4,
        ],
      ],
      [
        // valueOf 在条件比较中抛错：计数与部分结果一致。
        `function f(n) { let calls = 0; const o = { valueOf() { calls++; if (calls === 3) throw new RangeError("boom"); return calls; } }; let s = 0; try { for (let i = 0; i < n; i++) { if (o > i) s += i; } } catch (e) { return [s, calls, e.constructor.name]; } return [s, calls]; }`,
        [6],
      ],
      [
        // const 写保护在条件分支内保持。
        `function f(n) { const c = 1; let s = 0; try { for (let i = 0; i < n; i++) { if (i === 2) { c += 1; } s += i; } } catch (e) { return [s, e.constructor.name]; } return s; }`,
        [5],
      ],
      [
        // 条件分支与字符串 / BigInt 类型转换。
        `function f(n) { let out = ""; let r = 0n; for (let i = 0; i < n; i++) { if (typeof out === "string") out += i; if (r >= 0n) r += 1n; } return [out, Number(r)]; }`,
        [5],
      ],
    ];
    for (const [source, args] of cases) {
      expect(planKinds(source)).toContain(LOOP_PLAN_PROGRAM);
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("Cell 帧（闭包捕获）在条件分支下语义一致", () => {
    const source = `function f(n) {
      let s = 0;
      const g = () => s;
      for (let i = 0; i < n; i++) { if (i % 2 === 0) s += i; else s -= 1; }
      return g() + s;
    }`;
    expect(planKinds(source)).toContain(LOOP_PLAN_PROGRAM);
    expectVMMatchesNative(source, "f", [10]);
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

function hasSwitchAccumPlan(source: string, name = "f"): boolean {
  const { ir } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return ir.blocks.some((block) =>
    block.instructions.some(
      (instruction) =>
        instruction.op === "loop-plan" &&
        instruction.kind === "program" &&
        instruction.program.some((op) => op.op === "switch-accum"),
    ),
  );
}

describe("switch 整数表累加分派程序计划", () => {
  it("整数表跳转累加循环融合为程序计划且与原生一致", () => {
    const cases: Array<[string, string, unknown[]]> = [
      [
        "cases0to4",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i % 5) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              case 3: acc += 5; break;
              case 4: acc += 7; break;
              default: acc += 11;
            }
          }
          return acc;
        }`,
        [0, 1, 2, 3, 11, 23],
      ],
      [
        "outOfRangeDefault",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i % 7) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              case 3: acc += 5; break;
              case 4: acc += 8; break;
              default: acc += 13;
            }
          }
          return acc;
        }`,
        [0, 5, 14, 30],
      ],
      [
        "negativeDiscriminantDefault",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i - 3) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              case 3: acc += 5; break;
              case 4: acc += 8; break;
              default: acc += 13;
            }
          }
          return acc;
        }`,
        [0, 1, 5, 12],
      ],
      [
        "fractionalDiscriminant",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i / 2) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              case 3: acc += 5; break;
              case 4: acc += 8; break;
              default: acc += 13;
            }
          }
          return acc;
        }`,
        [1, 7, 15],
      ],
      [
        "nanDiscriminant",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i % 0) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              case 3: acc += 5; break;
              case 4: acc += 8; break;
              default: acc += 13;
            }
          }
          return acc;
        }`,
        [0, 1, 6],
      ],
      [
        "infinityAndNaNDiscriminant",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i / 0) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              default: acc += 13;
            }
          }
          return acc;
        }`,
        [0, 1, 5],
      ],
      [
        "negativeZeroMatchesZero",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (-i) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              default: acc += 13;
            }
          }
          return acc;
        }`,
        [0, 1, 4],
      ],
      [
        "hugeDiscriminant",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i * 1000000000000) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              default: acc += 13;
            }
          }
          return acc;
        }`,
        [0, 1, 4],
      ],
      [
        "sharedCaseTarget",
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i % 5) {
              case 0:
              case 1: acc += 1; break;
              case 2: acc += 2; break;
              case 3: acc += 3; break;
              default: acc += 4;
            }
          }
          return acc;
        }`,
        [0, 1, 7, 18],
      ],
      [
        "stringAccumulator",
        `function f(n) {
          let acc = "";
          for (let i = 0; i < n; i++) {
            switch (i % 3) {
              case 0: acc += "a"; break;
              case 1: acc += "b"; break;
              case 2: acc += "c"; break;
              default: acc += "d";
            }
          }
          return acc;
        }`,
        [0, 1, 7],
      ],
      [
        "bigintAccumulator",
        `function f(n) {
          let acc = 0n;
          for (let i = 0; i < n; i++) {
            switch (i % 4) {
              case 0: acc += 1n; break;
              case 1: acc += 2n; break;
              case 2: acc += 3n; break;
              default: acc += 4n;
            }
          }
          return String(acc);
        }`,
        [0, 1, 9],
      ],
      [
        "multiplyOperator",
        `function f(n) {
          let acc = 1;
          for (let i = 0; i < n; i++) {
            switch (i % 4) {
              case 0: acc *= 2; break;
              case 1: acc *= 3; break;
              case 2: acc *= 5; break;
              default: acc *= 7;
            }
          }
          return acc;
        }`,
        [0, 1, 5],
      ],
    ];
    for (const [, source, argList] of cases) {
      expect(hasSwitchAccumPlan(source)).toBe(true);
      for (const arg of argList) {
        expectVMMatchesNative(source, "f", [arg]);
      }
    }
  });

  it("非数字判别值按严格相等落到 default 且不做类型转换", () => {
    const cases: Array<[string, ...unknown[][]]> = [
      [
        `function f(n) {
          let acc = 0;
          const obj = {
            valueOf() { throw new Error("must not coerce"); },
            toString() { throw new Error("must not coerce"); },
          };
          for (let i = 0; i < n; i++) {
            switch (obj) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              default: acc += 4;
            }
          }
          return acc;
        }`,
        [0, 1, 5],
      ],
      [
        `function f(n, s) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (s) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              default: acc += 4;
            }
          }
          return acc;
        }`,
        [3, "1"],
        [3, 1],
        [3, "0"],
        [3, true],
      ],
    ];
    for (const [source, ...argsList] of cases) {
      expect(hasSwitchAccumPlan(source)).toBe(true);
      for (const args of argsList) {
        expectVMMatchesNative(source, "f", args);
      }
    }
  });

  it("Cell 帧闭包捕获、const 写保护与 TDZ 语义一致", () => {
    const closureSource = `function f(n) {
      let acc = 0;
      const read = () => acc;
      for (let i = 0; i < n; i++) {
        switch (i % 4) {
          case 0: acc += 1; break;
          case 1: acc += 2; break;
          case 2: acc += 3; break;
          default: acc += 4;
        }
      }
      return read();
    }`;
    expect(hasSwitchAccumPlan(closureSource)).toBe(true);
    expectVMMatchesNative(closureSource, "f", [9]);

    const constSource = `function f(n) {
      const acc = 0;
      try {
        for (let i = 0; i < n; i++) {
          switch (i % 4) {
            case 0: acc += 1; break;
            case 1: acc += 2; break;
            case 2: acc += 3; break;
            default: acc += 4;
          }
        }
      } catch (e) {
        return e.constructor.name;
      }
      return "ok";
    }`;
    expect(hasSwitchAccumPlan(constSource)).toBe(true);
    expectVMMatchesNative(constSource, "f", [0]);
    expectVMMatchesNative(constSource, "f", [1]);
    expectVMMatchesNative(constSource, "f", [5]);

    const tdzSource = `function f(n) {
      const keep = () => acc;
      try {
        for (let i = 0; i < n; i++) {
          switch (i % 4) {
            case 0: acc += 1; break;
            case 1: acc += 2; break;
            case 2: acc += 3; break;
            default: acc += 4;
          }
        }
      } catch (e) {
        return e.constructor.name + ":" + typeof keep;
      }
      let acc = 0;
      return "ok";
    }`;
    expect(hasSwitchAccumPlan(tdzSource)).toBe(true);
    expectVMMatchesNative(tdzSource, "f", [0]);
    expectVMMatchesNative(tdzSource, "f", [3]);
  });

  it("落空 / 穿透 / 混用运算符 / 稀疏 case 不融合但语义一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i % 5) {
              case 0: acc += 1; break;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
            }
          }
          return acc;
        }`,
        [12],
      ],
      [
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i % 5) {
              case 0: acc += 1;
              case 1: acc += 2; break;
              case 2: acc += 3; break;
              default: acc += 4;
            }
          }
          return acc;
        }`,
        [12],
      ],
      [
        `function f(n) {
          let acc = 1;
          for (let i = 0; i < n; i++) {
            switch (i % 4) {
              case 0: acc = 2; break;
              case 1: acc += 3; break;
              case 2: acc *= 5; break;
              default: acc *= 7;
            }
          }
          return acc;
        }`,
        [12],
      ],
      [
        `function f(n) {
          let acc = 0;
          for (let i = 0; i < n; i++) {
            switch (i % 5) {
              case 0: acc += 1; break;
              case 2: acc += 2; break;
              case 4: acc += 3; break;
              default: acc += 4;
            }
          }
          return acc;
        }`,
        [12],
      ],
    ];
    for (const [source, args] of cases) {
      expect(hasSwitchAccumPlan(source)).toBe(false);
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("常量池扰动、序列化往返与预解码后语义不变", () => {
    const source = `function f(n) {
      let acc = 0;
      for (let i = 0; i < n; i++) {
        switch (i % 5) {
          case 0: acc += 1; break;
          case 1: acc += 2; break;
          case 2: acc += 3; break;
          case 3: acc += 5; break;
          case 4: acc += 7; break;
          default: acc += 11;
        }
      }
      return acc;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(hasSwitchAccumPlan(source)).toBe(true);
    expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
    const permuted = permuteConstantPool(module, 31);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args: [23] })).toBe(
      native(source, "f", [23]),
    );
    expectVMMatchesNative(source, "f", [23]);
  });
});
