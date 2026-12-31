import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `INCREMENT_LOCAL` / `DECREMENT_LOCAL`：结果被丢弃的 `x++` / `x--`。
 *
 * 语句位置的更新表达式原本是
 * `load-local; to-numeric; update-numeric; store-local`（4 条指令 8 字节），
 * 优化器把它们融合成一条 2 字节指令。这是 `for (let i = 0; …; i++)` 的固定
 * 形状，也是循环热路径上占比最大的一段。
 *
 * 这里同时守住两侧：**该融合的融合**、**用到了值就不能融合**（后者的结果要留在
 * 栈上给外层表达式用）。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("槽位自增融合", () => {
  it("语句位置的 ++/-- 融合成 inc-local", () => {
    // 循环回边上的自增还会与累加、条件比较再融合成 accum-local-loop-step
    // （见 loop-back-edge-fusion.test.ts），所以这里断言「是 inc-local 家族」。
    const loop = ops(
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) { s += i; } return s; }`,
    );
    expect(
      loop.some(
        (op) =>
          op.startsWith("inc-cmp-local") ||
          op === "accum-local-loop-step" ||
          op === "loop-plan" ||
          op === "inc-local",
      ),
    ).toBe(true);
    expect(loop).not.toContain("update-numeric");
    expect(loop).not.toContain("to-numeric");

    // 前缀与后缀在语句位置语义相同，都融合。
    expect(ops(`function f() { let x = 0; x++; return x; }`)).toContain(
      "inc-local",
    );
    expect(ops(`function f() { let x = 0; ++x; return x; }`)).toContain(
      "inc-local",
    );
    expect(
      ops(`function f() { let x = 0; x--; return x; }`).some(
        (op) => op === "inc-local",
      ),
    ).toBe(true);
  });

  it("自减用 inc-local 的负 delta 表达，不是另一套指令序列", () => {
    const { ir } = compile(`function f() { let x = 5; x--; return x; }`, {
      functionName: "f",
      sourceType: "script",
    });
    const fused = ir.blocks.flatMap((block) =>
      block.instructions.filter(
        (instruction) => instruction.op === "inc-local",
      ),
    ) as { delta: number }[];
    expect(fused).toHaveLength(1);
    expect(fused[0]!.delta).toBe(-1);
  });

  it("表达式的值被使用时不做融合", () => {
    // 后缀：旧值要留给外层表达式，dup 还在栈上。
    for (const source of [
      `function f() { let x = 1; const y = x++; return [x, y]; }`,
      `function f() { let x = 1; const y = ++x; return [x, y]; }`,
      `function f() { let x = 1; return [x++, x]; }`,
      `function f() { let x = 1; return x++ + x; }`,
    ]) {
      expect(ops(source)).not.toContain("inc-local");
    }
  });

  it("逗号表达式丢弃值的位置仍然融合", () => {
    // `(x++, …)` 里 x++ 的值本来就被丢弃，融合不改变可观察行为。
    expect(ops(`function f() { let x = 1; return (x++, x * 10); }`)).toContain(
      "inc-local",
    );
  });

  it("语义与原生的四条指令一致", () => {
    const cases: [string, unknown[]][] = [
      [`function f() { let x = 5; x++; return x; }`, []],
      [`function f() { let x = 5; ++x; return x; }`, []],
      [`function f() { let x = 5; x--; return x; }`, []],
      // ToNumeric：字符串、NaN、BigInt。
      [`function f() { let x = "5"; x++; return x; }`, []],
      [`function f() { let x = "a"; x++; return String(x); }`, []],
      [`function f() { let x = 1n; x++; return String(x); }`, []],
      // ToNumeric 走用户的 valueOf。
      [
        `function f() { let o = { valueOf() { return 41; } }; let x = o; x++; return x; }`,
        [],
      ],
      // 常量与 TDZ 的抛错。
      [
        `function f() { const c = 1; try { c++; } catch (e) { return e.constructor.name + ":" + c; } }`,
        [],
      ],
      [
        `function f() { let x; try { x++; } catch (e) { return e.constructor.name; } }`,
        [],
      ],
      // 循环体内既有闭包捕获又有自增。
      [
        `function f() { let s = 0; for (let i = 0; i < 3; i++) { const g = () => i; s += g(); i++; } return s; }`,
        [],
      ],
      // while + 后缀自减作为条件。
      [
        `function f() { let n = 3; const r = []; while (n--) r.push(n); return r.join(","); }`,
        [],
      ],
      [`"use strict"; function f() { let x = 1.5; x++; return x; }`, []],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
