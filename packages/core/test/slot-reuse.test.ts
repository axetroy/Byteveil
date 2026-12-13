import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { native, runVM } from "./helpers.js";

/**
 * 临时槽位复用。
 *
 * IR 构建期的临时绑定按分配顺序独占槽位，函数体稍大就会越过 256，触发字节码
 * 位宽从 1 字节升到 2 字节。槽位复用按活跃性把互不冲突的临时值折叠到同一槽位，
 * 这里既验证语义不变，也验证槽位数确实不再随语句数线性增长。
 */

/** 生成 n 条 `const t{i} = [...a, b]` 语句：每条都分配多个临时槽。 */
function spreadHeavy(n: number): string {
  const body = Array.from(
    { length: n },
    (_, i) => `  const t${i} = [...a, b]; s += t${i}.length;`,
  ).join("\n");
  return `function f(a, b) { let s = 0;\n${body}\n  return s;\n}`;
}

describe("临时槽位复用", () => {
  it("槽位数不再随语句数线性增长", () => {
    const small = compile(spreadHeavy(10)).module.functions[0]!;
    const large = compile(spreadHeavy(120)).module.functions[0]!;
    // 每条语句引入多个临时槽，复用后同时活跃的临时值只有个位数。
    expect(large.localCount - small.localCount).toBeLessThan(120);
    expect(large.localCount).toBeLessThan(160);
  });

  it("展开密集的函数仍保持 1 字节操作数宽度", () => {
    const { module } = compile(spreadHeavy(120));
    expect(module.functions[0]!.localCount).toBeLessThan(256);
    expect(module.operandWidth).toBe(1);
  });

  it("展开密集函数的求值结果与原生一致", () => {
    const src = spreadHeavy(120);
    expect(runVM(src, "f", [[1, 2], [3]])).toBe(
      native(src, "f", [[1, 2], [3]]),
    );
  });

  it("循环中的解构 / 迭代器临时值跨块存活时语义不变", () => {
    const src = `function f(rows) {
      let total = 0;
      for (const [k, v] of rows) {
        total += k + v;
      }
      return total;
    }`;
    const rows = [
      [1, 2],
      [3, 4],
      [5, 6],
    ];
    expect(runVM(src, "f", [rows])).toBe(native(src, "f", [rows]));
  });

  it("try/finally 中的临时值在异常路径上仍可读", () => {
    const src = `function f(o) {
      let out = "";
      try {
        for (const [k, v] of o.rows) {
          if (v === 4) throw new Error("boom");
          out += k;
        }
      } catch (e) {
        out += ":" + e.message;
      } finally {
        out += ":" + o.rows.length;
      }
      return out;
    }`;
    const input = {
      rows: [
        [1, 2],
        [3, 4],
      ],
    };
    expect(runVM(src, "f", [input])).toBe(native(src, "f", [input]));
  });

  it("分支上分别定义的临时值不会互相覆盖", () => {
    const src = `function f(a, b) {
      let r;
      if (a > 0) {
        const [x, { y }] = [[a, 2], { y: b }];
        r = x.length + y;
      } else {
        const { u, v } = { u: b, v: a };
        r = u - v;
      }
      return r;
    }`;
    for (const [a, b] of [
      [3, 4],
      [-1, 5],
      [0, 7],
    ]) {
      expect(runVM(src, "f", [a, b])).toBe(native(src, "f", [a, b]));
    }
  });

  it("闭包捕获的循环变量按迭代取值", () => {
    const src = `function f(n) {
      const items = [];
      for (let i = 0; i < n; i++) {
        items.push(() => i);
      }
      return items.map((g) => g()).join(",");
    }`;
    expect(runVM(src, "f", [3])).toBe(native(src, "f", [3]));
  });
});
