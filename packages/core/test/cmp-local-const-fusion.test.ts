import { describe, expect, it } from "vitest";

import { compile, decode, disassemble, serialize } from "@byteveil/core";
import { execute } from "@byteveil/core/advanced";

import { expectVMThrows, expectVMMatchesNative } from "./helpers.js";

/**
 * 槽位-常量有序比较（`<` / `<=` / `>` / `>=`）：
 * 槽位与常量比较 + 「为假则跳转」。
 *
 * `if (n <= 1)` 原本是
 * `LOAD_LOCAL a; PUSH_CONST k; LESS_EQUAL; JUMP_IF_FALSE_SHORT`（四次分发），
 * 优化器把「读槽 + 压常量 + 比较」与条件跳转融进一条指令。
 *
 * 这里守住四件事：该融合的融合（四个有序运算符，含常量在左的原始常量）、
 * 比较结果被使用或顺序不符时不融合、语义与抛错时机不变（读槽 TDZ 检查在前，
 * 比较可能调用用户代码，然后才跳转）、短跳越界升格为长跳转后仍正确。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("槽位-常量比较 + 条件跳转融合", () => {
  it("< / <= / > / >= 融合为 cmp-local-const，并保留原运算符与常量", () => {
    for (const operator of ["<", "<=", ">", ">="] as const) {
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

  it("常量在左的原始常量比较融合为槽位在左的等价方向", () => {
    const cases: [string, string][] = [
      ["10 < n", ">"],
      ["10 <= n", ">="],
      ["10 > n", "<"],
      ["10 >= n", "<="],
    ];
    for (const [condition, expectedOperator] of cases) {
      const source = `function f(n) { if (${condition}) return 1; return 0; }`;
      const { ir } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      const fused = ir.blocks.flatMap((block) =>
        block.instructions.filter((i) => i.op === "cmp-local-const"),
      ) as { operator: string; value: unknown }[];
      expect(fused).toHaveLength(1);
      expect(fused[0]!.operator).toBe(expectedOperator);
      expect(fused[0]!.value).toBe(10);
      expect(ops(source)).not.toContain("binary");
    }
  });

  it("比较结果被使用时不做融合", () => {
    for (const source of [
      `function f(n) { const ok = n < 10; return ok; }`,
      `function f(n) { return n <= 1; }`,
      `function f(n) { return n > 1; }`,
      `function f(n) { return (n < 10) + 0; }`,
      `function f(n) { if (!(n < 10)) return 1; return 0; }`,
      `function f(n) { const list = [n < 10]; return list[0]; }`,
    ]) {
      expect(ops(source)).not.toContain("cmp-local-const");
    }
  });

  it("表达式在左、属性读取或对象常量时不融合", () => {
    for (const source of [
      // 左侧是表达式：比较前的指令不是一条 load-local。
      `function f(n) { if (n + 1 < 10) return 1; return 0; }`,
      `function f(n) { if (n * 2 > 10) return 1; return 0; }`,
      // 属性读取：不是常量比较。
      `function f(o) { if (o.n <= 1) return 1; return 0; }`,
      // 对象常量在左：交换两侧可能改变 ToPrimitive 的可观察顺序，保守跳过。
      `function f(n) { if (/a/ < n) return 1; return 0; }`,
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
      [`function f(n) { if (n > 10) return "gt"; return "le"; }`, [9]],
      [`function f(n) { if (n > 10) return "gt"; return "le"; }`, [10]],
      [`function f(n) { if (n > 10) return "gt"; return "le"; }`, [11]],
      [`function f(n) { if (n >= 10) return "ge"; return "lt"; }`, [9]],
      [`function f(n) { if (n >= 10) return "ge"; return "lt"; }`, [10]],
      // 常量在左：结果与原生一致。
      [`function f(n) { if (10 < n) return "gt"; return "le"; }`, [9]],
      [`function f(n) { if (10 < n) return "gt"; return "le"; }`, [10]],
      [`function f(n) { if (10 < n) return "gt"; return "le"; }`, [11]],
      [`function f(n) { if (10 <= n) return "ge"; return "lt"; }`, [9]],
      [`function f(n) { if (10 <= n) return "ge"; return "lt"; }`, [10]],
      [`function f(n) { if (10 > n) return "lt"; return "ge"; }`, [9]],
      [`function f(n) { if (10 > n) return "lt"; return "ge"; }`, [10]],
      [`function f(n) { if (10 >= n) return "le"; return "gt"; }`, [10]],
      [`function f(n) { if (10 >= n) return "le"; return "gt"; }`, [11]],
      // NaN：四个有序比较全部为假。
      [
        `function f(n) { if (n < 5) return "a"; if (n <= 5) return "b"; if (n > 5) return "c"; if (n >= 5) return "d"; return "e"; }`,
        [NaN],
      ],
      [
        `function f(n) { if (5 < n) return "a"; if (5 <= n) return "b"; if (5 > n) return "c"; if (5 >= n) return "d"; return "e"; }`,
        [NaN],
      ],
      // NaN 混在字符串 / undefined 比较里同样走原生语义。
      [`function f(s) { return s > "b" ? "gt" : "le"; }`, ["10"]],
      [`function f(s) { return "b" >= s ? "ge" : "lt"; }`, ["10"]],
      // null / undefined / boolean 走完整 JS 比较语义。
      [`function f(x) { return x <= 1 ? "le" : "gt"; }`, [null]],
      [`function f(x) { return x <= 1 ? "le" : "gt"; }`, [undefined]],
      [`function f(x) { return x > 1 ? "gt" : "le"; }`, [true]],
      [`function f(x) { return 1 < x ? "gt" : "le"; }`, [undefined]],
      // 循环内每轮求值（升序 / 降序循环都是固定形态）。
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i < 3) s += 1; else s += 2; } return s; }`,
        [5],
      ],
      [
        `function f(n) { let s = 0; for (let i = n; i > 0; i--) { s += i; } return s; }`,
        [5],
      ],
      // 比较可能调用用户 valueOf，调用次数与顺序必须与展开形态一致。
      [
        `function f() { let calls = 0; const o = { valueOf() { calls++; return 1; } }; const a = o < 2; const b = o <= 2; const c = o > 2; const d = o >= 2; return [a, b, c, d, calls]; }`,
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
      [
        `function f(x) { return x > 3 ? "gt" : "le"; }`,
        [
          {
            valueOf() {
              return 4;
            },
          },
        ],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("相等比较（== / != / === / !==）也融合并保留运算符", () => {
    for (const operator of ["==", "!=", "===", "!=="] as const) {
      const source = `function f(n) { if (n ${operator} 10) return 1; return 0; }`;
      const { ir } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      const fused = ir.blocks.flatMap((block) =>
        block.instructions.filter((i) => i.op === "cmp-local-const"),
      ) as { operator: string; value: unknown }[];
      expect(fused).toHaveLength(1);
      expect(fused[0]!.operator).toBe(operator);
      expect(fused[0]!.value).toBe(10);
      expect(ops(source)).not.toContain("binary");
    }
    // 常量在左的相等比较同样对称交换（undefined 不进常量池，不参与融合）。
    for (const [condition, expected] of [
      ["10 == n", "=="],
      ["null === n", "==="],
      ["null != n", "!="],
      ["undefined === n", "==="],
    ] as const) {
      const source = `function f(n) { if (${condition}) return 1; return 0; }`;
      const { ir } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      const fused = ir.blocks.flatMap((block) =>
        block.instructions.filter((i) => i.op === "cmp-local-const"),
      ) as { operator: string }[];
      if (condition.startsWith("undefined")) {
        expect(fused).toHaveLength(0);
        continue;
      }
      expect(fused).toHaveLength(1);
      expect(fused[0]!.operator).toBe(expected);
      expect(ops(source)).not.toContain("binary");
    }
  });

  it("undefined 常量不融合但语义正确", () => {
    for (const condition of ["undefined === n", "undefined != n"]) {
      const source = `function f(n) { if (${condition}) return 1; return 0; }`;
      expect(ops(source)).not.toContain("cmp-local-const");
      for (const arg of [undefined, null, 0]) {
        expectVMMatchesNative(source, "f", [arg]);
      }
    }
  });

  it("可选链 / 空值合并在平坦帧融合判空且语义一致", () => {
    const source =
      "function f(objs) { let s = 0; for (let i = 0; i < objs.length; i++) { s += objs[i]?.a ?? 0; } return s; }";
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const dis = disassemble(module);
    // 判空菱形已融合为可选中属性读取 / 空值合并超级指令，并随循环编成程序计划。
    expect(dis).toContain("LOOP_PLAN");
    expect(dis).not.toContain("PLAIN_CMP_LOOSE_EQUAL_LOCAL_CONST_SHORT");
    expect(dis).not.toContain("PLAIN_COPY_LOCAL");
    expectVMMatchesNative(source, "f", [[null, undefined, { a: 1 }, { a: 2 }]]);
    // `?.` 短路值就是原值：null / undefined 走默认值，falsy 的 0 / "" 保留。
    expectVMMatchesNative(
      "function f(o) { let x = o?.v ?? 7; return x; }",
      "f",
      [null],
    );
    expectVMMatchesNative(
      "function f(o) { let x = o?.v ?? 7; return x; }",
      "f",
      [undefined],
    );
    expectVMMatchesNative(
      "function f(o) { let x = o?.v ?? 7; return x; }",
      "f",
      [{ v: 0 }],
    );
    // 相等比较可能调用用户 valueOf / toString，比较次数与结果保持不变。
    expectVMMatchesNative("function f(x) { return x == null ? 1 : 0; }", "f", [
      {
        toString() {
          return "null";
        },
      },
    ]);
    // 短跳越界升格为长跳转。
    const body = Array.from({ length: 48 }, (_, i) => `s += ${i};`).join(" ");
    const longSource = `function g(v) { let s = 0; if (v === null) { ${body} } return s; }`;
    const longModule = compile(longSource, {
      functionName: "g",
      sourceType: "script",
    }).module;
    expect(disassemble(longModule)).toContain("CMP_STRICT_EQUAL_LOCAL_CONST ");
    expectVMMatchesNative(longSource, "g", [null]);
    expectVMMatchesNative(longSource, "g", [0]);
  });

  it("平坦帧函数使用无保护短跳变体", () => {
    for (const [operator, opcodeName] of [
      [">", "PLAIN_CMP_GREATER_THAN_LOCAL_CONST_SHORT"],
      [">=", "PLAIN_CMP_GREATER_EQUAL_LOCAL_CONST_SHORT"],
    ] as const) {
      const source = `function f(n) { if (n ${operator} 5) return 1; return 0; }`;
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(disassemble(module)).toContain(opcodeName);
      expectVMMatchesNative(source, "f", [4]);
      expectVMMatchesNative(source, "f", [5]);
      expectVMMatchesNative(source, "f", [6]);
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

  it("短跳越界时升格为长跳转并保持语义", () => {
    // 条件体足够长，使假分支跳转超过 i8 范围；builder 应把 opcode 升格为
    // 不带 _SHORT 的绝对跳转形态（四个有向比较共用同一套升格机制）。
    const body = Array.from({ length: 48 }, (_, i) => `s += ${i};`).join(" ");
    for (const [operator, longName, args] of [
      ["<=", "CMP_LESS_EQUAL_LOCAL_CONST ", [0, 2]],
      [">=", "CMP_GREATER_EQUAL_LOCAL_CONST ", [3, 2]],
    ] as const) {
      const source = `function f(n) { let s = 0; if (n ${operator} 1) { ${body} } return s; }`;
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      const dis = disassemble(module);
      expect(dis).toContain(longName);
      expect(dis).not.toContain(`${longName.trim()}_SHORT`);
      for (const arg of args) {
        expectVMMatchesNative(source, "f", [arg]);
      }
    }
  });

  it("序列化、解码后仍可执行（紧凑单字节编码）", () => {
    const { module } = compile(
      `function f(n) { if (n <= 1) return -1; let s = 0; for (let i = 0; i < n; i++) { if (i < 5) s += 1; else s += 2; } return s; }`,
      { functionName: "f", sourceType: "script" },
    );
    const decoded = decode(serialize(module));
    expect(decoded.opcodeWidth).toBe(1);
    for (const n of [0, 1, 2, 7]) {
      expect(execute(decoded, { args: [n] })).toBe(
        execute(module, { args: [n] }),
      );
    }
  });
});
