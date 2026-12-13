/**
 * 循环体块内 let/const 被闭包捕获的差分回归测试。
 *
 * 这些场景曾暴露真实语义 bug：VM 的 Cell 按帧一次性分配，循环体块内
 * 声明的 let 每轮复用同一槽，导致所有闭包共享最后一轮的值。修复后，
 * 每次进入循环体块时为被捕获的绑定换新 Cell。这里固化「闭包 + 循环 +
 * 共享状态」的组合，防止再次回归。
 */
import { describe, it } from "vitest";

import { expectVMMatchesNative } from "./helpers.js";

describe("循环体块 let 被闭包捕获（差分回归）", () => {
  it("for 循环：块内 let 各轮独立，闭包逃逸后按各自取值", () => {
    expectVMMatchesNative(
      `function f(n) {
        const fns = [];
        for (let i = 0; i < n; i++) {
          let local = i * 2;
          fns.push(function() { return local; });
        }
        return fns.map(g => g()).join(',');
      }`,
      "f",
      [5],
    );
  });

  it("for 循环：块内 let 与外层共享变量交互", () => {
    expectVMMatchesNative(
      `function f(n) {
        let total = 0;
        const fns = [];
        for (let i = 0; i < n; i++) {
          let local = i;
          fns.push(function(x) { local += x; total += local; return total; });
        }
        let s = 0;
        for (let j = 0; j < fns.length; j++) s += fns[j](1);
        return s;
      }`,
      "f",
      [6],
    );
  });

  it("while / do-while：块内 let 各轮独立", () => {
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        let i = 0;
        while (i < n) { let x = i; r.push(() => x + i); i++; }
        return r.map(g => g()).join(',');
      }`,
      "f",
      [4],
    );
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        let i = 0;
        do { let x = i; r.push(() => x * 10); i++; } while (i < n);
        return r.map(g => g()).join(',');
      }`,
      "f",
      [4],
    );
  });

  it("嵌套块与嵌套循环：每层块 let 各自捕获", () => {
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            let x = i + ':' + j;
            r.push(() => x);
          }
        }
        return r.map(g => g()).join('|');
      }`,
      "f",
      [3],
    );
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        for (let i = 0; i < n; i++) {
          { let x = i; { let y = x * 2; r.push(() => y); } }
        }
        return r.map(g => g()).join(',');
      }`,
      "f",
      [4],
    );
  });

  it("块内 let 被闭包写入：各轮写入互不影响", () => {
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        for (let i = 0; i < n; i++) {
          let x = i;
          r.push((v) => { x += v; return x; });
        }
        return r.map(g => g(100)).join(',');
      }`,
      "f",
      [4],
    );
  });

  it("块内 const 与解构声明的捕获", () => {
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        for (let i = 0; i < n; i++) {
          const x = { v: i };
          r.push(() => x.v);
        }
        return r.map(g => g()).join(',');
      }`,
      "f",
      [4],
    );
    expectVMMatchesNative(
      `function f(n) {
        const r = [];
        for (let i = 0; i < n; i++) {
          const [a, b] = [i, i + 1];
          r.push(() => a + b);
        }
        return r.map(g => g()).join(',');
      }`,
      "f",
      [4],
    );
  });

  it("未被捕获的块内 let 不受影响", () => {
    expectVMMatchesNative(
      `function f(n) {
        let s = 0;
        for (let i = 0; i < n; i++) { let x = i * 3; s += x; }
        return s;
      }`,
      "f",
      [10],
    );
  });
});
