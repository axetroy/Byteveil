import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

/**
 * `if` 分支体内部再开基本块时的汇合点连接。
 *
 * 分支体的控制流终点可能不是分支入口块（解构、嵌套 if、循环都会另开块），
 * 判断「是否需要补跳到汇合块」必须看当前块；否则分支体末尾的块会悬空在
 * `unreachable` 上，语句执行完就中断整个函数。
 */
describe("if 分支体内部的块连接", () => {
  it("分支体内对象解构后继续执行", () => {
    const src = `function f(a) {
      let r = 0;
      if (a > 0) {
        const { v } = { v: a + 1 };
        r = v;
      }
      return r;
    }`;
    for (const a of [3, -1]) {
      expect(runVM(src, "f", [a])).toBe(native(src, "f", [a]));
    }
  });

  it("分支体内数组解构后继续执行", () => {
    const src = `function f(a) {
      let r = 0;
      if (a > 0) {
        const [v] = [a + 1];
        r = v;
      }
      return r;
    }`;
    expect(runVM(src, "f", [3])).toBe(native(src, "f", [3]));
  });

  it("分支体解构且没有后续语句", () => {
    const src = `function f(a) {
      let r = 0;
      if (a > 0) {
        const { v } = { v: a + 1 };
      } else {
        r = 9;
      }
      return r;
    }`;
    expect(runVM(src, "f", [3])).toBe(native(src, "f", [3]));
    expect(runVM(src, "f", [-3])).toBe(native(src, "f", [-3]));
  });

  it("分支体内嵌套 if / 循环 / try 后继续执行", () => {
    const src = `function f(a) {
      let r = 0;
      if (a > 0) {
        if (a > 1) {
          r = 2;
        }
      }
      if (a > 0) {
        while (r < a) {
          r++;
        }
      }
      if (a > 0) {
        try {
          r += a;
        } catch (e) {
          r = -1;
        }
      }
      return r;
    }`;
    for (const a of [3, 1, 0]) {
      expect(runVM(src, "f", [a])).toBe(native(src, "f", [a]));
    }
  });

  it("两个分支都各自解构", () => {
    const src = `function f(a) {
      let r;
      if (a > 0) {
        const { x } = { x: a * 2 };
        r = x;
      } else {
        const [y] = [a - 1];
        r = y;
      }
      return r;
    }`;
    for (const a of [4, -2, 0]) {
      expect(runVM(src, "f", [a])).toBe(native(src, "f", [a]));
    }
  });
});
