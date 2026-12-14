import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMThrows, expectVMMatchesNative } from "./helpers.js";

/**
 * `CMP_*_LOCALS`：两个槽位比较 + 「为假则跳转」。
 *
 * 循环条件 `i < n` 原本是
 * `LOAD_LOCAL_PAIR a b; LESS_THAN; JUMP_IF_FALSE_SHORT`（6 字节、三次分发），优化器把
 * 比较与条件跳转融进一条指令（4 字节、一次分发）。融合跨越了终结符：比较结果
 * 不再上栈，条件跳转挂在指令自己身上，终结符只剩「比较为真」那一半的控制流。
 *
 * 这里守住三件事：该融合的融合、用到了比较结果就不能融合、以及求值顺序与抛错
 * 时机不变（TDZ 检查在前，比较可能调用用户代码，然后才跳转）。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("比较 + 条件跳转融合", () => {
  it("循环条件是 cmp-branch，不再压栈比较", () => {
    const loop = ops(
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) { s += i; } return s; }`,
    );
    expect(loop).toContain("cmp-branch");
    expect(loop).not.toContain("load-local2");
    expect(loop).not.toContain("binary");
    // 比较结果不再经过栈，`branch` 终结符也就不再需要。
    const { ir } = compile(
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) { s += i; } return s; }`,
      { functionName: "f", sourceType: "script" },
    );
    expect(
      ir.blocks.some(
        (block) =>
          block.terminator.op === "branch" &&
          block.instructions.some((i) => i.op === "binary"),
      ),
    ).toBe(false);
  });

  it("四个关系运算符都融合，并各自带上原来的运算符", () => {
    for (const operator of ["<", ">", "<=", ">="] as const) {
      const { ir } = compile(
        `function f(a, b) { if (a ${operator} b) return 1; return 0; }`,
        { functionName: "f", sourceType: "script" },
      );
      const fused = ir.blocks.flatMap((block) =>
        block.instructions.filter((i) => i.op === "cmp-branch"),
      ) as { operator: string; first: unknown; second: unknown }[];
      expect(fused).toHaveLength(1);
      expect(fused[0]!.operator).toBe(operator);
    }
  });

  it("相等比较同样融合", () => {
    for (const operator of ["===", "!==", "==", "!="] as const) {
      const fused = ops(
        `function f(a, b) { if (a ${operator} b) return 1; return 0; }`,
      );
      expect(fused).toContain("cmp-branch");
      expect(fused).not.toContain("binary");
    }
  });

  it("比较结果被使用时不做融合", () => {
    // 结果要落槽 / 返回 / 参与算术时，比较必须留在栈上。
    for (const source of [
      `function f(a, b) { const ok = a < b; return ok; }`,
      `function f(a, b) { return a < b; }`,
      `function f(a, b) { return (a < b) + 0; }`,
      `function f(a, b) { const list = [a < b]; return list[0]; }`,
      `function f(a, b) { if (!(a < b)) return 1; return 0; }`,
    ]) {
      expect(ops(source)).not.toContain("cmp-branch");
    }
  });

  it("与其它操作数混在一起时不融合", () => {
    // 条件不是「两个槽位直接比较」：属性读取、常量、三层表达式都不匹配。
    for (const source of [
      `function f(rows, n) { let s = 0; for (let i = 0; i < rows.length; i++) { s += i; } return s; }`,
      `function f(i) { if (i < 10) return 1; return 0; }`,
      `function f(a, b, c) { if (a < b + c) return 1; return 0; }`,
    ]) {
      expect(ops(source)).not.toContain("cmp-branch");
    }
  });

  it("语义与原生的三段展开一致", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(a, b) { if (a < b) return "lt"; if (a > b) return "gt"; return "eq"; }`,
        [1, 2],
      ],
      [
        `function f(a, b) { if (a < b) return "lt"; if (a > b) return "gt"; return "eq"; }`,
        [2, 1],
      ],
      [
        `function f(a, b) { if (a < b) return "lt"; if (a > b) return "gt"; return "eq"; }`,
        [2, 2],
      ],
      // 字符串比较走的是字符序，不是数值。
      [`function f(a, b) { return a <= b ? "le" : "gt"; }`, ["10", "9"]],
      // NaN：`<` 与 `>=` 同时为假。
      [
        `function f(a) { if (a < 0) return "neg"; if (a >= 0) return "pos"; return "nan"; }`,
        [NaN],
      ],
      // 比较会调用 valueOf，调用次数必须与展开形态完全一致。
      [
        `function f() { let calls = 0; const a = { valueOf() { calls++; return 1; } }; const b = { valueOf() { calls++; return 2; } }; const ok = a < b; return [ok, calls]; }`,
        [],
      ],
      // 循环条件每轮都要求值。
      [
        `function f(n) { const out = []; for (let i = 0; i < n; i++) { if (i === 2) out.push("two"); else if (i != 3) out.push(i); } return out; }`,
        [5],
      ],
      // 两个槽位比较 + 循环体内改写被比较的槽位。
      [
        `function f(n) { let i = 0, j = n; const out = []; while (i < j) { out.push(i + ":" + j); i++; j--; } return out; }`,
        [4],
      ],
      // 稀疏/空循环体，条件为假一次都不进。
      [`function f(n) { let i = 0; for (; i >= n; i++) {} return i; }`, [1]],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("TDZ 与抛错时机不变", () => {
    // 读未初始化的绑定：必须抛 ReferenceError，且发生在比较之前。
    for (const source of [
      `function f(a) { try { if (a < x) return 1; } catch (e) { return e.constructor.name; } let x = 5; return 0; }`,
      `function f() { try { if (p < q) return 1; } catch (e) { return e.constructor.name; } let p = 1, q = 2; return 0; }`,
    ]) {
      expectVMMatchesNative(source, "f", [1]);
    }
    // 两侧都未初始化时也要抛 ReferenceError（不是别的错误）。
    expectVMThrows(
      `function f() { if (p < q) return 1; let p = 1, q = 2; return 0; }`,
      "f",
      "ReferenceError",
    );
    // 比较本身抛错时，跳转不能发生、槽位不能被改动。
    expectVMMatchesNative(
      `function f() { let x = 1; const o = { valueOf() { throw new RangeError("boom"); } }; try { if (o < x) return 1; } catch (e) { return e.constructor.name + ":" + x; } return 0; }`,
      "f",
      [],
    );
  });
});
