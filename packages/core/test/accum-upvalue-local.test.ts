/**
 * 上值累加（accum-up-local）融合的差分回归测试。
 *
 * 闭包内 `local += x`（local 为捕获变量、x 为本函数局部）原展开为
 * `load-up; load-local; binary +; store-up` 四条指令，融合后为一条
 * ADD_ACCUMULATE_UPVALUE_LOCAL。这里验证融合后语义与原生一致，含：
 * - 多闭包各自隔离捕获变量
 * - 值位置（`return (local += x)`）不融合但仍正确
 * - 对象操作数触发 valueOf 的副作用顺序
 */
import { describe, it } from "vitest";

import { expectVM } from "./helpers.js";

describe("上值累加融合（accum-up-local）", () => {
  it("闭包内 local += x 与原生一致（多闭包隔离）", () => {
    expectVM(
      `function f() {
        const fns = [];
        for (let i = 0; i < 4; i++) {
          let local = i;
          fns.push(function (x) { local += x; return local; });
        }
        return fns.map((g) => g(10)).join(",");
      }`,
      "f",
      "10,11,12,13",
    );
  });

  it("嵌套闭包的上值累加", () => {
    expectVM(
      `function f() {
        let a = 1;
        function outer() {
          let b = 10;
          return function inner(x) { a += x; b += x; return a + b; };
        }
        const g = outer();
        return [g(2), g(3)].join(",");
      }`,
      "f",
      "15,21",
    );
  });

  it("值位置赋值 return (local += x) 仍正确", () => {
    expectVM(
      `function f() {
        let total = 0;
        function g(x) { let local = 5; return (local += x); }
        return g(3) + total;
      }`,
      "f",
      8,
    );
  });

  it("操作数触发 valueOf 副作用时顺序与原生一致", () => {
    expectVM(
      `function f() {
        let local = 1;
        const obj = { valueOf() { local = 100; return 5; } };
        function g(x) { local += x; return local; }
        return g(obj);
      }`,
      "f",
      // 复合赋值先读旧值 local=1，再求值 obj（valueOf 把 local 改成 100 并返回 5），
      // 然后 1 + 5 = 6 写回。融合指令必须保持这个求值顺序。
      6,
    );
  });
});
