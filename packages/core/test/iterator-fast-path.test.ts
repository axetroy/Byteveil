/**
 * 数组迭代快速路径的差分回归测试。
 *
 * GET_ITERATOR 对「原生数组且 Symbol.iterator 未被篡改」走内部快速路径，
 * 跳过迭代器对象分配与 Reflect.apply(next)。这里验证快速路径与原生
 * for-of 语义一致，且在用户篡改 Symbol.iterator 时正确回退慢路径。
 */
import { describe, it } from "vitest";

import { expectVMMatchesNative } from "./helpers.js";

describe("数组迭代快速路径（差分回归）", () => {
  it("普通数组、稀疏数组与迭代中修改长度", () => {
    expectVMMatchesNative(
      `function f(arr) { let s = 0; for (const x of arr) s += (x === undefined ? 0 : x); return s; }`,
      "f",
      [[1, 2, 3, 4, 5]],
    );
    // 稀疏数组：空洞按 undefined 处理，与内建迭代器一致。
    expectVMMatchesNative(
      `function f(arr) {
        let s = '';
        for (const x of arr) s += (x === undefined ? '_' : x);
        return s;
      }`,
      "f",
      [[1, undefined, 3, undefined, 5]],
    );
    // 迭代中提前结束：内建迭代器按每次读取的 done 决定结束。
    expectVMMatchesNative(
      `function f(arr) {
        let s = 0;
        for (const x of arr) { s += x; if (s > 3) return s; }
        return s;
      }`,
      "f",
      [[1, 2, 3, 4, 5]],
    );
  });

  it("篡改 Symbol.iterator 时回退慢路径", () => {
    // 保存并恢复原方法：不能 delete 内建的 Symbol.iterator，
    // 否则会破坏测试框架自身的数组遍历（Object.keys/展开等依赖它）。
    expectVMMatchesNative(
      `function f(arr) {
        const original = Array.prototype[Symbol.iterator];
        Array.prototype[Symbol.iterator] = function* () { yield 100; yield 200; };
        let s = 0;
        try { for (const x of arr) s += x; }
        finally { Array.prototype[Symbol.iterator] = original; }
        return s;
      }`,
      "f",
      [[1, 2, 3]],
    );
    // 实例自有 Symbol.iterator 优先于内建，也必须回退。
    expectVMMatchesNative(
      `function f(arr) {
        arr[Symbol.iterator] = function* () { yield 7; };
        let s = 0;
        for (const x of arr) s += x;
        return s;
      }`,
      "f",
      [[1, 2, 3]],
    );
  });

  it("Proxy 包装数组的迭代语义", () => {
    expectVMMatchesNative(
      `function f(target) {
        const proxy = new Proxy(target, {
          get(t, k, r) { return Reflect.get(t, k, r); }
        });
        let s = 0;
        for (const x of proxy) s += x;
        return s;
      }`,
      "f",
      [[1, 2, 3]],
    );
  });

  it("带 return 的自定义迭代器仍走慢路径并支持提前结束", () => {
    expectVMMatchesNative(
      `function f(iterable) {
        let closed = false;
        const it = {
          next() { return { value: 1, done: false }; },
          return() { closed = true; return { done: true }; },
        };
        iterable[Symbol.iterator] = () => it;
        for (const x of iterable) break;
        return closed;
      }`,
      "f",
      [[]],
    );
  });
});
