/**
 * 循环程序计划的跳转目标边界回归。
 *
 * 布局阶段裁掉末尾多余跳转后，指向该位置的标签必须落到程序末尾（本轮结束），
 * 不能产生 undefined 目标。曾导致 for-in 程序计划里的条件跳转编码为空目标，
 * 运行时回跳到 pc 0 形成死循环。
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

function assertProgramTargets(source: string, name = "f"): number {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  let count = 0;
  for (const block of ir.blocks) {
    for (const ins of block.instructions) {
      if (ins.op !== "loop-plan") continue;
      const program = "program" in ins ? ins.program : undefined;
      if (!program) continue;
      for (const op of program) {
        if (
          op.op === "jump" ||
          op.op === "branch-if-false" ||
          op.op === "branch-cmp" ||
          op.op === "branch-cmp-const"
        ) {
          expect(
            Number.isInteger(op.target),
            `${ins.kind} ${op.op} target must be integer, got ${String(op.target)}`,
          ).toBe(true);
          expect(op.target).toBeGreaterThanOrEqual(-1);
          expect(op.target).toBeLessThanOrEqual(program.length);
          count++;
        }
      }
    }
  }
  return count;
}

describe("循环程序计划跳转目标", () => {
  it("裁掉末尾跳转后条件跳转目标落到程序末尾", () => {
    const src = `function f(a) {
      let v0 = 2;
      for (const v12 in { p: a, q: a >= 5 }) {
        const v13 = 5;
        try {
          if (true) throw new TypeError("x");
        } catch (v14) {
          for (const v15 in { p: 1, q: 2 }) {
            v0 ??= (0 || (2 != v13));
          }
        } finally {
          let v19 = "-2";
        }
      }
      return v0;
    }`;
    expect(assertProgramTargets(src)).toBeGreaterThan(0);
    for (const a of [0, 2, 13.1, "abc"]) {
      expectVMMatchesNative(src, "f", [a]);
    }
  });

  it("嵌套 for-in 中 ??= 与 throw/catch/finally 的完整程序执行", () => {
    const src = `function f(a) {
      let v0 = 2;
      if (({ p: 7, q: 1 })) {
        a ??= ((3 / a) >>> (a | 1));
      } else {
        a += 1;
      }
      for (const v12 in { p: a, q: (a >= 5) }) {
        const v13 = 2;
        for (const v15 in { p: (v0 || "-2"), q: "0:" + v13 }) {
          v0 ??= (0 || (2 != v13));
        }
        try {
          if (({ p: 0, q: 0 })) throw new TypeError("fuzz");
        } catch (v14) {
          for (const v16 in { p: 1, q: 2 }) {
            v0 ??= (0 || (2 != v14));
          }
        } finally {
          let v19 = "x";
        }
      }
      return [v0, a];
    }`;
    expect(assertProgramTargets(src)).toBeGreaterThan(0);
    expectVMMatchesNative(src, "f", [13.100000000000001, 2]);
    expectVMMatchesNative(src, "f", ["0", "abc"]);
    expectVMMatchesNative(src, "f", [null, 1]);
  });
});
