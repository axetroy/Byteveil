import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `CMP_*_LOCAL_PROP_CONST`：局部槽位与另一个槽位的常量键属性比较 + 条件跳转。
 *
 * `for (let i = 0; i < arr.length; i++)` 的条件原本是
 * `LOAD_LOCAL_PAIR i arr; GET_PROPERTY_CONST length; BINARY <` + `branch`
 * （4 条指令、7 字节以上），融合后是一条带出边的指令。属性读取仍在运行时
 * 完成（可能是 getter），比较照搬 JS 原生运算符语义。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("属性比较 + 条件跳转融合", () => {
  it("arr.length 循环条件融合，不再有 get-property-const + binary", () => {
    // 循环体带调用，不进入程序计划，保留融合后的条件比较指令。
    const source = `function f(arr, g) { let s = 0; for (let i = 0; i < arr.length; i++) { if (arr[i] > 0) s += g(i); } return s; }`;
    const all = ops(source);
    expect(all).toContain("cmp-local-prop-const");
    expect(all).not.toContain("get-property-const");
  });

  it("八个关系运算符都融合", () => {
    for (const operator of ["<", ">", "<=", ">=", "===", "!==", "==", "!="]) {
      const source = `function f(a, o) { if (a ${operator} o.key) return 1; return 0; }`;
      expect(ops(source)).toContain("cmp-local-prop-const");
      expect(ops(source)).not.toContain("binary");
      expectVMMatchesNative(source, "f", [2, { key: 3 }]);
    }
  });

  it("属性键非常量时不融合", () => {
    const source = `function f(a, o, k) { if (a < o[k]) return 1; return 0; }`;
    expect(ops(source)).not.toContain("cmp-local-prop-const");
  });

  it("比较结果被使用时不融合", () => {
    for (const source of [
      `function f(a, o) { return a < o.key; }`,
      `function f(a, o) { const ok = a < o.key; return ok; }`,
      `function f(a, o) { return (a < o.key) + 0; }`,
    ]) {
      expect(ops(source)).not.toContain("cmp-local-prop-const");
    }
  });

  it("语义与原生一致（getter、字符串、NaN、稀疏循环）", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += i; return s; }`,
        [Array.from({ length: 30 }, (_, i) => i)],
      ],
      [
        `function f(a, o) { return a <= o.key ? "le" : "gt"; }`,
        ["10", { key: "9" }],
      ],
      [
        `function f(a, o) { if (a < o.key) return "lt"; return "no"; }`,
        [NaN, { key: 0 }],
      ],
      [
        `function f(n) { let calls = 0; const o = { get key() { calls++; return n; } }; let i = 0; while (i < o.key) i++; return [i, calls]; }`,
        [5],
      ],
      [
        `function f(a, o) { try { if (a < o.key) return 1; } catch (e) { return e.constructor.name; } return 0; }`,
        [1, null],
      ],
      // TDZ：读槽先检查。
      [
        `function f(o) { try { if (x < o.key) return 1; } catch (e) { return e.constructor.name; } let x = 1; return 0; }`,
        [{ key: 2 }],
      ],
      // getter 抛错时不跳转。
      [
        `function f(a) { const o = { get key() { throw new RangeError("boom"); } }; try { if (a < o.key) return 1; } catch (e) { return e.constructor.name; } return 0; }`,
        [1],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
