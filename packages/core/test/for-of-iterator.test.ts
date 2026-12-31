import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `for…of` 专用指令：`ITERATOR_OPEN` + `ITERATOR_NEXT_*_BRANCH`。
 *
 * 展开形态的循环头是「CALL next + 对象检查（8 条）+ 读 done + 分支 + 读
 * value」，十余条指令；融合后循环头只剩一条 `ITERATOR_NEXT_*_BRANCH`。
 * 语义必须与展开形态逐项一致：next 只读一次、done 先于 value 求值、
 * done 为真时不读 value、next() 返回非对象抛 TypeError、IteratorClose 时机。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("for-of 专用指令", () => {
  it("循环头融合成快/慢两条专用 iterator-next 路径，且不再有逐轮类型判断", () => {
    const source = `function f(arr) { let s = 0; for (const x of arr) s += x; return s; }`;
    const list = ops(source);
    expect(list).toContain("iterator-open");
    expect(list).toContain("iterator-is-fast");
    expect(list).toContain("iterator-next-fast-branch");
    expect(list).toContain("iterator-next-slow-branch");
    expect(list).not.toContain("iterator-step");
    expect(list).not.toContain("iterator-next-branch");
    expectVMMatchesNative(source, "f", [[1, 2, 3, 4]]);
  });

  it("数组 for-of 走下标访问快路径，守卫失败回退迭代协议", () => {
    const source = `function f(arr) { let s = 0; for (const x of arr) s += x; return s; }`;
    const list = ops(source);
    // 两条超级指令把守卫与每轮迭代步各压成一次分发；
    // 累加型循环体进一步融合为数组迭代累加循环步。
    expect(list).toContain("check-array-iterable");
    expect(list).toContain("array-index-accum-loop-step");
    // 守卫只做一次，快路径不再逐轮调用 next
    expect(list.filter((op) => op === "check-array-iterable")).toHaveLength(1);
    expectVMMatchesNative(source, "f", [[1, 2, 3, 4]]);
    // 自定义迭代器走慢路径，语义不变
    expectVMMatchesNative(source, "f", ["abc"]);
    expectVMMatchesNative(source, "f", [new Set([1, 2, 3])]);
  });

  it("数组 / 字符串 / Map / Set 与原生一致", () => {
    expectVMMatchesNative(
      `function f(a) { let s = 0; for (const x of a) s += x; return s; }`,
      "f",
      [[1, 2, 3]],
    );
    expectVMMatchesNative(
      `function f() { let s = ""; for (const c of "ab") s += c + ","; return s; }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() { let s = ""; for (const [k, v] of new Map([["a", 1]])) s += k + v; return s; }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() { let s = 0; for (const x of new Set([1, 2, 2])) s += x; return s; }`,
      "f",
      [],
    );
  });

  it("迭代中改变数组长度按 length 重新判断", () => {
    // 数组在函数内部构造：实参对象会被两个引擎共享，原地改写会让两边互相污染。
    expectVMMatchesNative(
      `function f() { const a = [1, 2]; let s = ""; for (const x of a) { s += x; if (a.length < 4) a.push(9); if (s.length > 6) break; } return s; }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() { const a = [1, 2, 3]; let n = 0; for (const x of a) { n++; if (n === 1) a.length = 0; } return n; }`,
      "f",
      [],
    );
  });

  it("next 只读取一次（getter 只触发一次）", () => {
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

  it("done 为真时不读取 value", () => {
    expectVMMatchesNative(
      `function f() {
        let valueReads = 0;
        const o = { [Symbol.iterator]() { return { next() { return { get done() { return true; }, get value() { valueReads++; return 1; } }; } }; } };
        for (const x of o) { void x; }
        return valueReads;
      }`,
      "f",
      [],
    );
  });

  it("done 与 value 的求值顺序与原生一致", () => {
    expectVMMatchesNative(
      `function f() {
        const order = [];
        const o = { [Symbol.iterator]() { return { next() { return { get done() { order.push("done"); return order.length > 2; }, get value() { order.push("value"); return 1; } }; } }; } };
        let n = 0;
        for (const x of o) n += x;
        return [n, order.join(",")];
      }`,
      "f",
      [],
    );
  });

  it("next 返回非对象时抛 TypeError，且不关闭迭代器", () => {
    expectVMMatchesNative(
      `function f() {
        let closed = 0;
        const o = { [Symbol.iterator]() { return { next() { return 1; }, return() { closed++; return {}; } }; } };
        let name = "none";
        try { for (const x of o) { void x; } } catch (e) { name = e.constructor.name; }
        return [name, closed];
      }`,
      "f",
      [],
    );
  });

  it("不可迭代的值与非函数迭代器方法都抛 TypeError", () => {
    expectVMMatchesNative(
      `function f() { try { for (const x of 1) { void x; } } catch (e) { return e.constructor.name; } return "none"; }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() { const o = { [Symbol.iterator]: 1 }; try { for (const x of o) { void x; } } catch (e) { return e.constructor.name; } return "none"; }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() { try { for (const x of null) { void x; } } catch (e) { return e.constructor.name; } return "none"; }`,
      "f",
      [],
    );
  });

  it("break 触发 return()，数组的 break 不调用 return", () => {
    expectVMMatchesNative(
      `function f() {
        let closed = 0;
        const o = { [Symbol.iterator]() { let i = 0; return { next() { return { value: i++, done: false }; }, return() { closed++; return {}; } }; } };
        for (const x of o) { if (x === 2) break; }
        return closed;
      }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f(a) { let s = 0; for (const x of a) { if (x > 2) break; s += x; } return s; }`,
      "f",
      [[1, 2, 3]],
    );
  });

  it("篡改 Array.prototype[Symbol.iterator] 后回退到通用路径", () => {
    expectVMMatchesNative(
      `function f(a) {
        const old = Array.prototype[Symbol.iterator];
        Array.prototype[Symbol.iterator] = function () {
          let i = 0;
          const self = this;
          return { next() { return i < self.length ? { value: self[i++] * 2, done: false } : { value: undefined, done: true }; } };
        };
        try { let s = 0; for (const x of a) s += x; return s; } finally { Array.prototype[Symbol.iterator] = old; }
      }`,
      "f",
      [[1, 2, 3]],
    );
  });

  it("稀疏数组的空洞按 undefined 迭代", () => {
    expectVMMatchesNative(
      `function f(a) { let n = 0; for (const x of a) { if (x === undefined) n++; } return n; }`,
      "f",
      [new Array(3)],
    );
  });

  it("嵌套 for-of 与闭包捕获循环变量", () => {
    expectVMMatchesNative(
      `function f(a) { let s = 0; for (const x of a) for (const y of a) s += x * y; return s; }`,
      "f",
      [[1, 2]],
    );
    expectVMMatchesNative(
      `function f(a) { const fs = []; for (const x of a) fs.push(() => x); return fs.map((g) => g()).join(","); }`,
      "f",
      [[1, 2, 3]],
    );
  });

  it("for-await 仍走原先的异步路径", () => {
    const source = `async function f(a) { let s = 0; for await (const x of a) s += x; return s; }`;
    expect(ops(source)).not.toContain("iterator-next-branch");
    expect(ops(source)).not.toContain("iterator-next-fast-branch");
    expect(ops(source)).not.toContain("iterator-next-slow-branch");
  });
});
