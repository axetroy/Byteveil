/**
 * 通用循环不变量外提（版本化循环）：数值算术表达式。
 *
 * 守卫只做 `typeof === "number"` 判断，不触发用户代码；守卫通过时把循环不变
 * 的算术表达式外提到循环前并缓存，快路径循环读缓存；守卫失败（字符串 / 对象 /
 * BigInt）走原始慢循环，逐轮 valueOf 与抛错时机保持不变。
 */
import { describe, expect, it } from "vitest";

import { OP, compile } from "@byteveil/core";
import { collectUsedOpcodes } from "@byteveil/core/advanced";

import { expectVMMatchesNative, loopPlanKinds } from "./helpers.js";

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("数值循环不变量外提（版本化）", () => {
  it("i < n - 1 外提后快路径成为循环计划，慢路径保留原表达式", () => {
    const source = `function f(n) { let s = 0; for (let i = 0; i < n - 1; i++) s += i; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = irOps(source);
    expect(ops).toContain("loop-plan");
    expect(ops).toContain("unary");
    expect(loopPlanKinds(module)).toContain(0);
    expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
    // 慢路径仍保留逐轮计算的 binary-const。
    expect(ops).toContain("binary-const");
    for (const n of [0, 1, 2, 10]) {
      expectVMMatchesNative(source, "f", [n]);
    }
  });

  it("非 number 操作数走慢路径，valueOf 调用次数与抛错时机一致", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(n) {
          let calls = 0;
          const bound = { valueOf() { calls++; return 4; } };
          let s = 0;
          for (let i = 0; i < bound - 1; i++) s += i;
          return [s, calls];
        }`,
        [],
      ],
      [
        `function f(n) {
          let calls = 0;
          const bound = { valueOf() { calls++; return "4"; } };
          let s = 0;
          for (let i = 0; i < bound - 1; i++) s += i;
          return [s, calls];
        }`,
        [],
      ],
      [
        `function f() {
          const bound = { valueOf() { throw new RangeError("boom"); } };
          try {
            for (let i = 0; i < bound - 1; i++) {}
            return "no";
          } catch (e) {
            return e.constructor.name;
          }
        }`,
        [],
      ],
      [
        `function f() {
          let s = 0n;
          for (let i = 0n; i < 5n - 1n; i++) s += i;
          return String(s);
        }`,
        [],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i < n - 1; i++) s += i; return s; }`,
        [Number.NaN],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i < n - 1; i++) s += i; return s; }`,
        ["5"],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("循环体内不变量表达式也外提，且 valueOf 语义保留", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(n, k) { let s = 0; for (let i = 0; i < n; i++) s += k - 1; return s; }`,
        [5, 10],
      ],
      [
        `function f(n, k) {
          let calls = 0;
          const step = { valueOf() { calls++; return 2; } };
          let s = 0;
          for (let i = 0; i < n; i++) s += step - 1;
          return [s, calls];
        }`,
        [4],
      ],
      [
        `function f(n, a, b) { let s = 0; for (let i = 0; i < n; i++) s += a * b; return s; }`,
        [5, 3, 4],
      ],
      [
        `function f(n, a, b) {
          let calls = 0;
          const x = { valueOf() { calls++; return 3; } };
          let s = 0;
          for (let i = 0; i < n; i++) s += x * b;
          return [s, calls];
        }`,
        [4, 0, 2],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("循环内被改写的上界 / 捕获绑定 / TDZ 不参与外提", () => {
    const cases: [string, unknown[]][] = [
      // 上界在循环体内被改写：每轮重读，不能外提。
      [
        `function f(n) { let r = 0; for (let i = 0; i < n - 1; i++) { r += 1; n -= 1; } return r; }`,
        [10],
      ],
      // 闭包捕获上界并可被调用改写：不满足不变量条件。
      [
        `function f(n) {
          const bump = () => { n -= 1; };
          let s = 0;
          for (let i = 0; i < n - 1; i++) { s += i; bump(); }
          return s;
        }`,
        [8],
      ],
      // 上界处于 TDZ：读槽先抛 ReferenceError。
      [
        `function f() {
          let s = 0;
          try { for (let i = 0; i < n - 1; i++) s += i; }
          catch (e) { return e.constructor.name; }
          let n = 3;
        }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("映射 arguments 的形参不参与外提", () => {
    const source = `function f(n) {
      let s = 0;
      for (let i = 0; i < arguments[0] - 1; i++) {
        s += i;
        arguments[0] = 0;
      }
      return s;
    }`;
    expectVMMatchesNative(source, "f", [8]);
  });
});
