import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * 循环变量的 per-iteration 绑定刷新（REFRESH_BINDING）。
 *
 * `for (let i …)` 每轮换一枚新 Cell，唯一目的是让**此前创建的闭包**各自捕获本轮
 * 的值；没有嵌套函数引用该绑定时槽位身份不可观察。运行时一条 REFRESH_BINDING
 * 要复制整张 cells 数组并新建 Cell，是循环里最贵的指令，所以编译器只对被捕获的
 * 绑定发射。这里同时守住 「该省的要省」 与 「该留的必须留」 两侧。
 */

/** 编译后全部基本块里的 op 序列。 */
function opSequence(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

function refreshCount(source: string): number {
  return opSequence(source).filter((op) => op === "refresh-binding").length;
}

describe("循环变量绑定刷新", () => {
  it("未被闭包捕获时不为循环变量发射 REFRESH_BINDING", () => {
    // 经典 for：循环头 let 与循环体 let 都不被嵌套函数引用。
    expect(
      refreshCount(
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`,
      ),
    ).toBe(0);
    expect(
      refreshCount(
        `function f(xs) { let s = 0; for (const x of xs) { s += x; } return s; }`,
      ),
    ).toBe(0);
    expect(
      refreshCount(
        `function f(o) { let s = 0; for (const k in o) { s += o[k]; } return s; }`,
      ),
    ).toBe(0);
  });

  it("被闭包捕获时仍为循环变量发射 REFRESH_BINDING", () => {
    expect(
      refreshCount(
        `function f(n) { const r = []; for (let i = 0; i < n; i++) r.push(() => i); return r; }`,
      ),
    ).toBeGreaterThan(0);
    expect(
      refreshCount(
        `function f(xs) { const r = []; for (const x of xs) r.push(() => x); return r; }`,
      ),
    ).toBeGreaterThan(0);
    expect(
      refreshCount(
        `function f(o) { const r = []; for (const k in o) r.push(() => k); return r; }`,
      ),
    ).toBeGreaterThan(0);
  });

  it("捕获到闭包的循环变量按迭代取值", () => {
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        for (let i = 0; i < n; i++) r.push(() => i);
        return r.map((g) => g());
      }`,
      "f",
      [4],
    );
    expectVMMatchesNative(
      `function f(xs) {
        const r = [];
        for (const x of xs) r.push(() => x);
        return r.map((g) => g());
      }`,
      "f",
      [[1, 2, 3]],
    );
    expectVMMatchesNative(
      `function f(o) {
        const r = [];
        for (const k in o) r.push(() => k);
        return r.map((g) => g());
      }`,
      "f",
      [{ a: 1, b: 2 }],
    );
    // 解构循环目标：每个绑定都各自捕获本轮的值。
    expectVMMatchesNative(
      `function f(m) {
        const r = [];
        for (const [a, b] of m) r.push(() => a + b);
        return r.map((g) => g());
      }`,
      "f",
      [
        [
          [1, 2],
          [3, 4],
        ],
      ],
    );
  });

  it("循环体内改写捕获变量仍按迭代隔离", () => {
    expectVMMatchesNative(
      `function f() {
        const r = [];
        for (let i = 0; i < 3; i++) {
          const g = () => i;
          i = i + 0;
          r.push(g);
        }
        return r.map((h) => h());
      }`,
      "f",
    );
    // 外层捕获、内层不捕获：只为外层变量刷新。
    expectVMMatchesNative(
      `function f() {
        const r = [];
        for (let i = 0; i < 2; i++) {
          for (let j = 0; j < 2; j++) {
            r.push(() => i + ":" + j);
          }
        }
        return r.map((g) => g());
      }`,
      "f",
    );
  });

  it("未捕获的循环变量不刷新也不影响闭包外的可见结果", () => {
    expectVMMatchesNative(
      `function f(xs) {
        let last = -1;
        for (const x of xs) { last = x; }
        return last;
      }`,
      "f",
      [[5, 6, 7]],
    );
  });

  // 循环体块内直接声明的 let/const 也属块作用域：每次迭代都是新绑定，
  // 闭包应捕获各自那一轮的值。此前 VM 的 Cell 按帧一次性分配，所有迭代
  // 共享同一槽，闭包拿到的都是最后一轮的值（回归测试）。
  it("循环体块内声明的 let 被闭包捕获时按迭代隔离", () => {
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        for (let i = 0; i < n; i++) { let x = i; r.push(() => x); }
        return r.map((g) => g()).join(',');
      }`,
      "f",
      [4],
    );
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        let i = 0;
        while (i < n) { let x = i; r.push(() => x); i++; }
        return r.map((g) => g()).join(',');
      }`,
      "f",
      [4],
    );
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        let i = 0;
        do { let x = i; r.push(() => x); i++; } while (i < n);
        return r.map((g) => g()).join(',');
      }`,
      "f",
      [4],
    );
    // 块内 let 也被闭包写入时，各轮互不影响。
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        for (let i = 0; i < n; i++) {
          let x = i;
          r.push((v) => { x += v; return x; });
        }
        return r.map((g) => g(10)).join(',');
      }`,
      "f",
      [4],
    );
  });
});
