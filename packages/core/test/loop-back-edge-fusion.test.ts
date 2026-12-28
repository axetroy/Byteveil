/**
 * 循环回边融合：`inc-local` + 紧接块内的条件比较 → 一条 `inc-cmp-*`。
 *
 * `for (let i = 0; i < n; i++)` 的 IR 是「块 A: inc-local; jump B」加
 * 「块 B: cmp-*; jump 体」。回边每轮走两次分发，而自增与比较之间没有任何
 * 可观察点，合并后语义逐字一致。
 *
 * 这里守两侧：**该融合的融合**（形状），以及**语义没有漂移**（差分）。特别
 * 是「循环上界每轮重读」——本优化只合并自增与比较，绝不能顺手把上界提到循环外。
 */
import { describe, expect, it } from "vitest";

import { OP, compile } from "@byteveil/core";
import { collectUsedOpcodes } from "@byteveil/core/advanced";

import { expectVMMatchesNative } from "./helpers.js";

function opLists(source: string, name = "f"): string[][] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.map((block) => block.instructions.map((i) => i.op));
}

function has(source: string, op: string, name = "f"): boolean {
  return opLists(source, name).some((ops) => ops.includes(op));
}

describe("回边融合的形状", () => {
  it("上界是槽位且块末是累加时融合成 accum-local-loop-step", () => {
    expect(
      has(
        "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
        "accum-local-loop-step",
      ),
    ).toBe(true);
  });

  it("上界是属性时融合成 inc-cmp-local-prop-const", () => {
    expect(
      has(
        "function f(arr) { let s = 0; for (let i = 0; i <= arr.length; i++) s += arr[i]; return s; }",
        "inc-cmp-local-prop-const",
      ),
    ).toBe(true);
  });

  it("<= 同样融合", () => {
    expect(
      has(
        "function f(n) { let s = 0; for (let i = 0; i <= n; i++) s += i; return s; }",
        "inc-cmp-local",
      ),
    ).toBe(true);
    expect(
      has(
        "function f(a) { let s = 0; for (let i = 0; i <= a.length; i++) s += i; return s; }",
        "inc-cmp-local-prop-const",
      ),
    ).toBe(true);
  });

  it("倒序循环（i--）不融合，保留 inc-local", () => {
    const ops = opLists(
      "function f(n) { let s = 0; for (let i = n; i > 0; i--) s += i; return s; }",
    ).flat();
    expect(ops).toContain("inc-local");
    expect(ops).not.toContain("inc-cmp-local");
  });

  it("自增不在块末时不融合", () => {
    // while 体里先自增再累加：inc 之后还有指令，回边不是「inc 紧接条件」。
    const ops = opLists(
      "function f(n) { let i = 0; let s = 0; while (i < n) { i++; s += i; } return s; }",
    ).flat();
    expect(ops).toContain("inc-local");
    expect(ops).not.toContain("inc-cmp-local");
  });

  it("回边为真直接跳回循环体，热循环内不再有无条件 JUMP", () => {
    const { module } = compile(
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }",
      { functionName: "f", sourceType: "script" },
    );
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.ACCUM_LOCAL_LOOP_STEP_SHORT)).toBe(true);
    expect(used.has(OP.JUMP_SHORT)).toBe(false);
    expect(used.has(OP.JUMP)).toBe(false);
  });

  it("属性上界的回边同样省去无条件 JUMP", () => {
    const { module } = compile(
      "function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += i; return s; }",
      { functionName: "f", sourceType: "script" },
    );
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.INC_CMP_LESS_THAN_LOCAL_PROP_SHORT)).toBe(true);
    expect(used.has(OP.JUMP_SHORT)).toBe(false);
    expect(used.has(OP.JUMP)).toBe(false);
  });
});

describe("回边融合的语义", () => {
  const cases: [string, unknown[]][] = [
    // 上界每轮重读：循环体内改变 n / length。
    [
      `function f(n) { let r = 0; for (let i = 0; i < n; i++) { r += 1; n -= 1; } return r; }`,
      [10],
    ],
    [
      // 实参在两次执行间会被改写，数组在函数内部构造。
      `function f() { const arr = [1, 2, 3, 4, 5, 6]; let r = 0; for (let i = 0; i < arr.length; i++) { r += arr[i]; arr.pop(); } return r; }`,
      [],
    ],
    // 循环变量被闭包捕获：每轮一个新绑定。
    [
      `function f(n) { const gs = []; for (let i = 0; i < n; i++) gs.push(() => i); return gs.map((g) => g()).join(","); }`,
      [4],
    ],
    // 空循环 / 不执行的循环。
    [`function f(n) { for (let i = 0; i < n; i++) {} return n; }`, [0]],
    [`function f(n) { for (let i = 0; i <= n; i++) {} return n; }`, [3]],
    // ToNumeric：初值是字符串，自增后变数字。
    [
      `function f() { let r = []; for (let i = "0"; i < 3; i++) r.push(i); return r.join("|"); }`,
      [],
    ],
    // BigInt。
    [
      `function f() { let r = []; for (let i = 0n; i < 3n; i++) r.push(i); return r.join("|"); }`,
      [],
    ],
    // 常量绑定自增抛 TypeError。
    [
      `function f() { try { for (const i = 0; i < 3; i++) {} } catch (e) { return e.constructor.name; } }`,
      [],
    ],
    // 循环条件依赖循环变量与参数的混合比较。
    [
      `function f(a, b) { let s = 0; for (let i = a; i < b; i++) s += i; return s; }`,
      [2, 7],
    ],
    // 嵌套循环：两层回边都融合。
    [
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) s += i * j; return s; }`,
      [6],
    ],
    // 比较含 NaN：跳转极性翻转不能换成「反向比较运算符」。
    [
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += 1; return s; }`,
      [Number.NaN],
    ],
    [
      `function f(n) { let s = 0; for (let i = 0; i <= n; i++) s += 1; return s; }`,
      [Number.NaN],
    ],
    // 其余比较运算符（走公共回边辅助）：仍与原生一致。
    [
      `function f() { let n = -5, s = 0; for (let i = 0; i > n; i++) { s += i; n += 2; } return s; }`,
      [],
    ],
    [
      `function f() { let n = 0, s = 0; for (let i = 0; i >= n; i++) { s += i; n += 2; } return s; }`,
      [],
    ],
    [
      `function f(n) { let s = 0; for (let i = 0; i !== n; i++) s += i; return s; }`,
      [5],
    ],
    [
      `function f(n) { let s = 0; for (let i = 0; i != n; i++) s += i; return s; }`,
      [5],
    ],
    [
      `function f(arr) { let s = 0; for (let i = 0; i !== arr.length; i++) s += arr[i]; return s; }`,
      [[1, 2, 3]],
    ],
  ];

  for (const [source, args] of cases) {
    it(`与原生一致: ${source.slice(0, 48)}…`, () => {
      expectVMMatchesNative(source, "f", args);
    });
  }
});
