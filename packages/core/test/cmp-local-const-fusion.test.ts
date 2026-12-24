import { describe, expect, it } from "vitest";

import {
  compile,
  decodeRegModuleBinary,
  encodeRegModuleBinary,
  ROP,
} from "@byteveil/core";
import { expectVMThrows, expectVMMatchesNative } from "./helpers.js";

/**
 * 槽位与常量比较 + 「为假则跳转」融合（`cmp-local-const`）。
 *
 * `if (n <= 1)` 原本是 `load-local; push-const; binary; branch`，优化器把
 * 「读槽 + 常量 + 比较」与条件跳转融进一个 IR 节点，降级为 `CMP_BRANCH`。
 *
 * 这里守住四件事：该融合的融合（`<` / `<=`）、比较结果被使用或顺序颠倒时不融合、
 * 语义与抛错时机不变（读槽 TDZ 检查在前，比较可能调用用户代码，然后才跳转）、
 * 目标函数体较大时仍正确跳转。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("槽位-常量比较 + 条件跳转融合", () => {
  it("< 与 <= 融合为 cmp-local-const，并保留原运算符与常量", () => {
    for (const operator of ["<", "<="] as const) {
      const { ir } = compile(
        `function f(n) { if (n ${operator} 10) return 1; return 0; }`,
        { functionName: "f", sourceType: "script" },
      );
      const fused = ir.blocks.flatMap((block) =>
        block.instructions.filter((i) => i.op === "cmp-local-const"),
      ) as { operator: string; value: unknown }[];
      expect(fused).toHaveLength(1);
      expect(fused[0]!.operator).toBe(operator);
      expect(fused[0]!.value).toBe(10);
      // 比较结果不再经过栈，`branch` 终结符也就不再需要。
      expect(
        ops(`function f(n) { if (n ${operator} 10) return 1; return 0; }`),
      ).not.toContain("binary");
    }
  });

  it("比较结果被使用时不做融合", () => {
    for (const source of [
      `function f(n) { const ok = n < 10; return ok; }`,
      `function f(n) { return n <= 1; }`,
      `function f(n) { return (n < 10) + 0; }`,
      `function f(n) { if (!(n < 10)) return 1; return 0; }`,
      `function f(n) { const list = [n < 10]; return list[0]; }`,
    ]) {
      expect(ops(source)).not.toContain("cmp-local-const");
    }
  });

  it("常量在左、或与表达式混在一起时不融合", () => {
    for (const source of [
      // 常量在左：IR 是 push-const; load-local; binary，不是「读槽 + 压常量」。
      `function f(n) { if (10 < n) return 1; return 0; }`,
      `function f(n) { if (1 <= n) return 1; return 0; }`,
      // 左侧是表达式：比较前的指令不是一条 load-local。
      `function f(n) { if (n + 1 < 10) return 1; return 0; }`,
      // 属性读取：不是常量比较。
      `function f(o) { if (o.n <= 1) return 1; return 0; }`,
    ]) {
      expect(ops(source)).not.toContain("cmp-local-const");
    }
  });

  it("语义与原生的四段展开一致", () => {
    const cases: [string, unknown[]][] = [
      // 边界值与阈值两侧。
      [`function f(n) { if (n <= 1) return "le"; return "gt"; }`, [0]],
      [`function f(n) { if (n <= 1) return "le"; return "gt"; }`, [1]],
      [`function f(n) { if (n <= 1) return "le"; return "gt"; }`, [2]],
      [`function f(n) { if (n < 10) return "lt"; return "ge"; }`, [9]],
      [`function f(n) { if (n < 10) return "lt"; return "ge"; }`, [10]],
      // NaN：`<` 与 `<=` 都为假。
      [
        `function f(n) { if (n < 5) return "a"; if (n <= 5) return "b"; return "c"; }`,
        [NaN],
      ],
      // 字符串比较按字符序。
      [`function f(s) { return s <= "b" ? "le" : "gt"; }`, ["10"]],
      [`function f(s) { return s <= "b" ? "le" : "gt"; }`, ["b"]],
      [`function f(s) { return s <= "b" ? "le" : "gt"; }`, ["c"]],
      // null / undefined / boolean 走完整 JS 比较语义。
      [`function f(x) { return x <= 1 ? "le" : "gt"; }`, [null]],
      [`function f(x) { return x <= 1 ? "le" : "gt"; }`, [undefined]],
      [`function f(x) { return x < 1 ? "lt" : "ge"; }`, [true]],
      // 循环内每轮求值（阈值比较是动态条件的固定形态）。
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i < 3) s += 1; else s += 2; } return s; }`,
        [5],
      ],
      // 比较可能调用用户 valueOf，调用次数与顺序必须与展开形态一致。
      [
        `function f() { let calls = 0; const o = { valueOf() { calls++; return 1; } }; const a = o < 2; const b = o <= 2; return [a, b, calls]; }`,
        [],
      ],
      // 阈值两侧都参与用户的 valueOf（常量是对象时不走本融合，见下）。
      [
        `function f(x) { return x <= 3 ? "le" : "gt"; }`,
        [
          {
            valueOf() {
              return 2;
            },
          },
        ],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("TDZ 与抛错时机不变", () => {
    // 读未初始化的绑定：必须在比较之前抛 ReferenceError。
    expectVMMatchesNative(
      `function f() { try { if (x < 5) return 1; } catch (e) { return e.constructor.name; } let x = 1; return 0; }`,
      "f",
      [],
    );
    expectVMThrows(
      `function f() { if (x < 5) return 1; let x = 1; return 0; }`,
      "f",
      "ReferenceError",
    );
    // 比较本身抛错时不能发生跳转，且槽位不被改动。
    expectVMMatchesNative(
      `function f() { let x = 1; const o = { valueOf() { throw new RangeError("boom"); } }; try { if (o <= 2) return 1; } catch (e) { return e.constructor.name + ":" + x; } return 0; }`,
      "f",
      [],
    );
  });

  it("大函数体中的比较分支使用绝对跳转并保持语义", () => {
    const body = Array.from({ length: 48 }, (_, i) => `s += ${i};`).join(" ");
    const source = `function f(n) { let s = 0; if (n <= 1) { ${body} } return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(Array.from(module.functions[0]!.code)).toContain(ROP.CMP_BRANCH);
    expectVMMatchesNative(source, "f", [0]);
    expectVMMatchesNative(source, "f", [2]);
  });

  it("容器序列化、解码后仍可往返", () => {
    const source =
      "function f(n) { if (n <= 1) return -1; let s = 0; for (let i = 0; i < n; i++) { if (i < 5) s += 1; else s += 2; } return s; }";
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(decodeRegModuleBinary(encodeRegModuleBinary(module))).toEqual(
      module,
    );
    for (const n of [0, 1, 2, 7]) {
      expectVMMatchesNative(source, "f", [n]);
    }
  });
});
