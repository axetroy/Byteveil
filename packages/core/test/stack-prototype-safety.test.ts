import { describe, expect, it } from "vitest";

import { runVM } from "./helpers.js";

/**
 * VM 内部数组的原型安全回归测试。
 *
 * 寄存器文件、词法环境单元格与实参数组都用截断原型链的裸数组/数组字面量维护，
 * 下标写入只产生自有属性，不会沿原型链触发 Array.prototype 上的同名属性。
 * Test262 的 expressions/array/11.1.4_4-5-1.js 就在 Array.prototype 上装了只读的
 * "0"，若内部数组退化成普通数组，帧寄存器写入会抛 TypeError；此处固化该行为。
 *
 * 注意：污染必须由 VM 脚本自身在编译之后制造——宿主的 acorn 解析器同样会被
 * 污染的 Array.prototype 影响，因此不能在测试进程里提前改写。
 */
describe("VM 内部数组不受原型上的数字属性影响", () => {
  it("Array.prototype 存在只读数字属性时，嵌套调用仍正常", () => {
    const src = `
      function f(n) {
        function add(a, b) { return a + b; }
        Object.defineProperty(Array.prototype, "0", {
          value: 100, writable: false, configurable: true,
        });
        let s = 0;
        for (let i = 0; i < n; i++) s = add(s, i);
        return s;
      }
    `;
    try {
      // 10 次嵌套调用：每个新帧的寄存器文件都在污染之后创建。
      expect(runVM(src, "f", [10])).toBe(45);
    } finally {
      // 清理，避免污染同进程内的其他用例。
      delete (Array.prototype as unknown as Record<string, unknown>)["0"];
    }
  });

  it("Object.prototype 存在数字 setter 时，嵌套调用不会触发它", () => {
    const src = `
      function f(n) {
        function twice(x) { return x * 2; }
        Object.defineProperty(Object.prototype, "0", {
          set() { throw new Error("prototype setter should not run"); },
          configurable: true,
        });
        return twice(n);
      }
    `;
    try {
      expect(runVM(src, "f", [21])).toBe(42);
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)["0"];
    }
  });

  it("下标越过 4 之后的内部数组仍不受原型污染影响", () => {
    // 内部数组（寄存器文件 / cells / argv）都会写下标 0 以外的位置：这里污染
    // "5"（只读）与 "6"（访问器），并让被测函数传入 7 个实参、建一个 7 元素
    // 数组字面量——两条路径都要写到下标 5 / 6。用普通数组实现会抛 TypeError。
    const src = `
      function f() {
        Object.defineProperty(Array.prototype, "5", {
          value: 100, writable: false, configurable: true,
        });
        Object.defineProperty(Array.prototype, "6", {
          get() { return 200; }, configurable: true,
        });
        function sum(a, b, c, d, e, g, h) { return a + b + c + d + e + g + h; }
        const arr = [1, 2, 3, 4, 5, 6, 7];
        return sum(1, 2, 3, 4, 5, 6, arr.length * 7);
      }
    `;
    try {
      expect(runVM(src, "f")).toBe(70);
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)["5"];
      delete (Array.prototype as unknown as Record<string, unknown>)["6"];
    }
  });
});
