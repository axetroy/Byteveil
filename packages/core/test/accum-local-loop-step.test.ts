import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import {
  LOOP_PLAN_ACCUM_LOCAL_ARITH,
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, loopPlanKinds } from "./helpers.js";

/**
 * 本地循环步超级指令：块末 `accum-local`（+）或 `accum-local-mul`（*）与
 * 回边 `inc-cmp-local`（<）合并为一条 `accum-local-loop-step`，对应
 * ACCUM_LOCAL_LOOP_STEP / ACCUM_MUL_LOCAL_LOOP_STEP(_SHORT)。
 *
 * 这里守住融合形状、长短跳转升格、平坦帧标志，以及读槽 / 算术 /
 * 写保护 / 自增的检查顺序与原生逐项一致。
 */

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("本地循环步超级指令", () => {
  it("s += i 的 for 循环合并成 add 循环步", () => {
    const source = `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("loop-plan");
    expect(irOps(source)).not.toContain("inc-cmp-local");
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.LOOP_PLAN)).toBe(true);
    expect(used.has(OP.ADD_LOCAL_TO_ACC_AND_STORE)).toBe(false);
    expect(used.has(OP.INC_CMP_LESS_THAN_LOCALS_SHORT)).toBe(false);
    expectVMMatchesNative(source, "f", [10]);
  });

  it("s += i * j 的内层循环合并成 mul 循环步", () => {
    const source = `function f(n) { let s = 0; for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) s += i * j; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const fused = irOps(source)
      .map((op, index) => ({ op, index }))
      .filter((x) => x.op === "loop-plan");
    expect(fused).toHaveLength(1);
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.LOOP_PLAN)).toBe(true);
    expectVMMatchesNative(source, "f", [12]);
  });

  it("do-while 的同块回边也合并", () => {
    const source = `function f(n) { let s = 0; let i = 0; do { s += i; i++; } while (i < n); return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("loop-plan");
    expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
    expectVMMatchesNative(source, "f", [20]);
  });

  it("不满足固定形状时保留原有指令", () => {
    const arith = compile(
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) s -= i; return s; }`,
      { functionName: "f", sourceType: "script" },
    ).module;
    expect(loopPlanKinds(arith)).toEqual([LOOP_PLAN_ACCUM_LOCAL_ARITH]);
    for (const source of [
      // 循环体内含调用：无法线性化为程序计划，也保留原循环步指令。
      `function f(n) { let s = 0; for (let i = 0; i <= n; i++) { s += Math.abs(i); } return s; }`,
      `function f(n) { let s = 0; for (let i = n; i > 0; i--) { if (i & 1) s += Math.abs(i); else s += i; } return s; }`,
    ]) {
      expect(irOps(source)).not.toContain("loop-plan");
    }
  });

  it("宽操作数与序列化往返后语义不变", () => {
    // 超过 255 个槽位迫使 operandWidth = 2，覆盖指令的 u16 读取分支。
    const decls = Array.from(
      { length: 260 },
      (_, k) => `let v${k} = ${k};`,
    ).join("");
    const use = Array.from({ length: 260 }, (_, k) => `s += v${k};`).join("");
    const source = `function f(n) { ${decls} let s = 0; let i = 0; ${use} s = 0; for (; i < n; i++) s += i; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("loop-plan");
    expect(module.operandWidth).toBe(2);
    expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
    validateModule(module);

    const permuted = permuteConstantPool(module, 13);
    const decoded = decode(serialize(permuted));
    expect(decoded.operandWidth).toBe(2);
    expect(collectUsedOpcodes(decoded).has(OP.LOOP_PLAN)).toBe(true);
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    expect(predecoded.operandWidth).toBe(2);
    expect(collectUsedOpcodes(predecoded).has(OP.LOOP_PLAN)).toBe(true);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args: [4] })).toBe(
      (new Function(`${source}; return f;`)() as (n: number) => number)(4),
    );
    expectVMMatchesNative(source, "f", [4]);
  });

  it("平坦帧函数保留平坦标志并使用同一循环步指令", () => {
    const source = `function f(n, s) { var i = 0; for (; i < n; i++) s += i; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("loop-plan");
    expect(module.functions[0]!.flags & 1024).toBe(1024);
    expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
    expectVMMatchesNative(source, "f", [20, 7]);
  });

  it("语义与原生一致（valueOf 改写索引 / 上界、写保护、BigInt、捕获）", () => {
    const cases: [string, unknown[]][] = [
      // valueOf 在加法中改写索引：自增必须看到改写后的值。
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
      // const 累加目标：先执行 valueOf，再抛 TypeError。
      [
        `function f() {
          let calls = 0;
          const c = { valueOf() { calls++; return 1; } };
          let i = 0;
          try { for (; i < 3; i++) c += i; }
          catch (e) { return [e.constructor.name, calls, i]; }
        }`,
        [],
      ],
      // const 索引：读槽与加法完成后才在自增处抛 TypeError。
      [
        `function f() {
          let calls = 0;
          let s = { valueOf() { calls++; return 1; } };
          try { for (const i = 0; i < 3; i++) s += i; }
          catch (e) { return [e.constructor.name, calls]; }
        }`,
        [],
      ],
      // valueOf 改写上界：比较必须读改写后的上界槽。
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
      // BigInt 索引与累加。
      [
        `function f(n) {
          let s = 0n;
          for (let i = 0n; i < n; i++) s += i * i;
          return String(s);
        }`,
        [5n],
      ],
      // 闭包捕获循环变量：每轮绑定独立。
      [
        `function f(n) {
          const gs = [];
          let s = 0;
          for (let i = 0; i < n; i++) {
            gs.push(() => i);
            s += i;
          }
          return [s, gs.map((g) => g()).join(",")];
        }`,
        [4],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
