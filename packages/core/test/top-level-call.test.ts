import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { createExecutor } from "@byteveil/core/advanced";

/**
 * 顶层调用（RuntimeHandle.call）的固定开销优化回归测试。
 *
 * 两条被优化的路径都必须保持原生语义：
 * - 实参复制：小数组走数组字面量（CreateDataProperty），不得被原型上的
 *   数字 setter / 只读属性拦截；
 * - callee 句柄按 fid 复用：同一函数对象的 `arguments.callee` 必须是同一个
 *   对象，用户挂在它上面的属性在下次调用时仍然可见。
 */
describe("顶层调用", () => {
  it("实参复制不受 Object.prototype 数字 setter 影响", () => {
    const { module } = compile(`function f(a, b) { return a + b; }`, {
      functionName: "f",
      sourceType: "script",
    });
    const executor = createExecutor(module);
    let triggered = 0;
    Object.defineProperty(Object.prototype, "0", {
      set() {
        triggered++;
      },
      configurable: true,
    });
    try {
      expect(executor.call(0, [1, 2])).toBe(3);
      expect(triggered).toBe(0);
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)["0"];
    }
  });

  it("同一 fid 的 callee 句柄身份稳定（arguments.callee 跨调用可观察）", () => {
    const { module } = compile(
      `function f(n) {
        var seen = arguments.callee.__called === true;
        arguments.callee.__called = true;
        return seen ? n * 2 : n;
      }`,
      { functionName: "f", sourceType: "script" },
    );
    const executor = createExecutor(module);
    expect(executor.call(0, [21])).toBe(21);
    expect(executor.call(0, [21])).toBe(42);
    // 与原生对照：同一函数对象上的标记同样会保留下来。
    const native = new Function(
      `return function f(n) {
        var seen = arguments.callee.__called === true;
        arguments.callee.__called = true;
        return seen ? n * 2 : n;
      };`,
    )() as (n: number) => number;
    expect(native(21)).toBe(21);
    expect(native(21)).toBe(42);
  });
});
