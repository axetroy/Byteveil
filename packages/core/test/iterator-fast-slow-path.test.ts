import { describe, expect, it } from "vitest";

import { compile, disassemble } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `for-of` 快 / 慢双路径版本化。
 *
 * `ITERATOR_OPEN` 之后只做一次 `ITERATOR_IS_FAST` 判定，循环体编译成
 * `ITERATOR_NEXT_FAST_BRANCH` 与 `ITERATOR_NEXT_SLOW_BRANCH` 两份专用路径，逐轮不再
 * 判 `isFastIterator`；两条路径必须共享同样的 break / continue / 异常关闭语义。
 */

function asmFor(source: string): string {
  const { module } = compile(source, {
    functionName: "f",
    sourceType: "script",
  });
  return disassemble(module);
}

describe("for-of 快/慢双路径", () => {
  it("一次类型判定 + 两条专用迭代步，且循环内不再有 isFastIterator 检查", () => {
    const asm = asmFor(
      `function f(arr) { let s = 0; for (const x of arr) s += Math.abs(x) * 2; return s; }`,
    );
    expect(asm).toContain("ITERATOR_IS_FAST");
    expect(asm).toContain("ITERATOR_NEXT_FAST_BRANCH");
    expect(asm).toContain("ITERATOR_NEXT_SLOW_BRANCH");
    expect(asm).not.toMatch(/^\s*\d+: ITERATOR_NEXT(_UNCHECKED)?_BRANCH /m);
    expect(asm.match(/ITERATOR_IS_FAST/g)).toHaveLength(1);
  });

  it("数组快路径、自定义迭代器慢路径与原生一致", () => {
    expectVMMatchesNative(
      `function f() { let s = 0; for (const x of [1, 2, 3, 4]) s += x; return s; }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f(o) {
        let s = 0;
        for (const x of o) s += x;
        return s;
      }`,
      "f",
      [
        {
          [Symbol.iterator]() {
            let i = 0;
            return {
              next() {
                return i < 4
                  ? { value: i++, done: false }
                  : { value: undefined, done: true };
              },
            };
          },
        },
      ],
    );
  });

  it("篡改 Array.prototype[Symbol.iterator] 后走慢路径", () => {
    const asm = asmFor(
      `function f(a) {
        const old = Array.prototype[Symbol.iterator];
        Array.prototype[Symbol.iterator] = function () { let i = 0; return { next() { return i < this.length ? { value: this[i++] * 2, done: false } : { value: undefined, done: true }; } }; };
        try { let s = 0; for (const x of a) s += Math.abs(x) * 2; return s; } finally { Array.prototype[Symbol.iterator] = old; }
      }`,
    );
    expect(asm).toContain("ITERATOR_IS_FAST");
    expect(asm).toContain("ITERATOR_NEXT_SLOW_BRANCH");
    expectVMMatchesNative(
      `function f(a) {
        const old = Array.prototype[Symbol.iterator];
        Array.prototype[Symbol.iterator] = function () { let i = 0; return { next() { return i < this.length ? { value: this[i++] * 2, done: false } : { value: undefined, done: true }; } }; };
        try { let s = 0; for (const x of a) s += Math.abs(x) * 2; return s; } finally { Array.prototype[Symbol.iterator] = old; }
      }`,
      "f",
      [[1, 2, 3]],
    );
  });

  it("两条路径的 break / continue / return / throw 与 IteratorClose 一致", () => {
    for (const makeIterable of [
      `const it = [1, 2, 3, 4, 5];`,
      `const it = { [Symbol.iterator]() { let i = 0; return {
        next() { return i < 5 ? { value: i++, done: false } : { value: undefined, done: true }; },
        return() { closed++; return {}; }
      }; } };`,
    ]) {
      expectVMMatchesNative(
        `function f() {
          let closed = 0;
          ${makeIterable}
          let s = 0;
          for (const x of it) { if (x === 2) continue; if (x === 4) break; s += x; }
          return [s, closed];
        }`,
        "f",
        [],
      );
      expectVMMatchesNative(
        `function f() {
          let closed = 0;
          ${makeIterable}
          let s = 0;
          for (const x of it) { s += x; if (x === 3) return [s, closed]; }
          return [-1, closed];
        }`,
        "f",
        [],
      );
      expectVMMatchesNative(
        `function f() {
          let closed = 0;
          ${makeIterable}
          let s = 0;
          try { for (const x of it) { s += x; if (x === 3) throw new Error("boom"); } }
          catch (e) { return [s, e.message, closed]; }
          return [-1, "none", closed];
        }`,
        "f",
        [],
      );
    }
  });

  it("解构目标、嵌套 for-of 与闭包捕获在两条路径上均一致", () => {
    for (const pairs of [
      [
        [1, 2],
        [3, 4],
        [5, 6],
      ],
      {
        [Symbol.iterator]() {
          let i = 0;
          const data = [
            [1, 2],
            [3, 4],
            [5, 6],
          ];
          return {
            next() {
              return i < data.length
                ? { value: data[i++], done: false }
                : { value: undefined, done: true };
            },
          };
        },
      },
    ]) {
      expectVMMatchesNative(
        `function f(pairs) {
          let s = 0;
          for (const [a, b] of pairs) {
            for (const [c, d] of pairs) s += a * b + c * d;
          }
          return s;
        }`,
        "f",
        [pairs],
      );
      expectVMMatchesNative(
        `function f(pairs) {
          const fs = [];
          for (const [a, b] of pairs) fs.push(() => a + b);
          return fs.map((g) => g()).join(",");
        }`,
        "f",
        [pairs],
      );
    }
  });

  it("next getter 只读一次，慢路径逐轮不重复判定迭代器类型", () => {
    expectVMMatchesNative(
      `function f() {
        let reads = 0;
        const it = { i: 0, get next() { reads++; return function () { return this.i < 2 ? { value: this.i++, done: false } : { value: undefined, done: true }; }; } };
        const o = { [Symbol.iterator]() { return it; } };
        let s = 0;
        for (const x of o) s += x;
        return [s, reads];
      }`,
      "f",
      [],
    );
  });

  it("for-await 不版本化，仍走异步路径", () => {
    const asm = asmFor(
      `async function f(a) { let s = 0; for await (const x of a) s += x; return s; }`,
    );
    expect(asm).not.toContain("ITERATOR_IS_FAST");
    expect(asm).not.toContain("ITERATOR_NEXT_FAST_BRANCH");
    expect(asm).not.toContain("ITERATOR_NEXT_SLOW_BRANCH");
  });

  it("过大的循环体保守退回单路径，避免产物膨胀", () => {
    const body = `${"t++; ".repeat(40)}`.repeat(5);
    const asm = asmFor(
      `function f(a) { let s = 0; let t = 0; for (const x of a) { ${body} s += x; } return s; }`,
    );
    expect(asm).toContain("ITERATOR_NEXT_UNCHECKED_BRANCH");
    expect(asm).not.toContain("ITERATOR_IS_FAST");
  });
});
