/**
 * 高级语法 AOT 优化（四）：迭代器协议 for-of 累加计划（LOOP_PLAN kind 8）。
 *
 * 覆盖：
 * - 慢路径 `iterator-next-slow-branch` + 写循环变量 + `init-binding` / `accum-local`
 *   整段循环融合成单条 LOOP_PLAN；
 * - 语义与原生逐项一致：数组快路径 / 自定义迭代器 / 生成器、done 与 value
 *   getter 求值顺序、next getter 只读一次、next 抛错不关闭、结果非对象、
 *   循环体累加抛错触发 IteratorClose(throw)、关闭错误被吞掉、TDZ / const 写保护；
 * - 序列化、常量池扰动与预解码后仍可执行。
 */
import { describe, expect, it } from "vitest";

import {
  OP,
  compile,
  decode,
  disassemble,
  serialize,
  validateModule,
} from "@byteveil/core";
import {
  LOOP_PLAN_ITERATOR_FOR_OF,
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, loopPlanKinds, native } from "./helpers.js";

const SUM_SOURCE = `function f(it) {
  let s = 0;
  for (const x of it) s += x;
  return s;
}`;

describe("迭代器 for-of 累加计划", () => {
  it("慢路径循环融合为 LOOP_PLAN kind 8", () => {
    const { ir, module } = compile(SUM_SOURCE, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = ir.blocks.flatMap((block) =>
      block.instructions.map((instruction) => instruction.op),
    );
    expect(ops).toContain("loop-plan");
    expect(loopPlanKinds(module)).toContain(LOOP_PLAN_ITERATOR_FOR_OF);
    expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
    const dis = disassemble(module);
    expect(dis).toContain("LOOP_PLAN");
    expect(dis).not.toContain("ITERATOR_NEXT_SLOW_BRANCH");
  });

  it("数组 / 自定义迭代器 / 生成器累加与原生一致", () => {
    expectVMMatchesNative(SUM_SOURCE, "f", [[1, 2, 3, 4]]);
    expectVMMatchesNative(SUM_SOURCE, "f", [[]]);
    expectVMMatchesNative(SUM_SOURCE, "f", [[null, 1, undefined]]);
    const factory = {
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
    };
    expectVMMatchesNative(SUM_SOURCE, "f", [factory]);
    expectVMMatchesNative(
      `function f(n) {
        function* g(m) { for (let i = 0; i < m; i++) yield i * 2; }
        let s = 0;
        for (const x of g(n)) s += x;
        return s;
      }`,
      "f",
      [6],
    );
    // 循环变量 / 累加为字符串时保持 JS 字符串拼接语义。
    expectVMMatchesNative(
      `function f(it) {
        let s = "";
        for (const x of it) s += x + "|";
        return s;
      }`,
      "f",
      [[1, 2, 3]],
    );
  });

  it("next getter 只读一次、done / value 求值顺序与原生一致", () => {
    expectVMMatchesNative(
      `function f() {
        let reads = 0;
        const it = {
          i: 0,
          get next() {
            reads++;
            return function () {
              return this.i < 2
                ? { value: this.i++, done: false }
                : { value: undefined, done: true };
            };
          },
        };
        const o = { [Symbol.iterator]() { return it; } };
        let s = 0;
        for (const x of o) s += x;
        return [s, reads];
      }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() {
        let valueReads = 0;
        const it = {
          i: 0,
          next() {
            if (this.i < 2) { this.i++; return { value: this.i, done: 0 }; }
            return {
              get done() { return 1; },
              get value() { valueReads++; return 99; },
            };
          },
        };
        const o = { [Symbol.iterator]() { return it; } };
        let s = 0;
        for (const x of o) s += x;
        return [s, valueReads];
      }`,
      "f",
      [],
    );
  });

  it("next / 结果对象 / done / value 异常不触发 IteratorClose", () => {
    const makeSource = (nextBody: string): string => `function f() {
      let closed = 0;
      const o = {
        [Symbol.iterator]() {
          return {
            next() { ${nextBody} },
            return() { closed++; return {}; },
          };
        },
      };
      let s = 0;
      try {
        for (const x of o) s += x;
      } catch (e) {
        return [e.constructor.name, closed, s];
      }
      return ["ok", closed, s];
    }`;
    for (const body of [
      `throw new RangeError("next");`,
      `return 1;`,
      `return { get done() { throw new RangeError("done"); } };`,
      `return { done: false, get value() { throw new RangeError("value"); } };`,
    ]) {
      expectVMMatchesNative(makeSource(body), "f", []);
    }
  });

  it("循环体累加抛错时关闭迭代器并吞掉关闭错误", () => {
    const makeSource = (valueExpr: string, returnBody: string): string =>
      `function f() {
        let closed = 0;
        const it = {
          i: 0,
          next() {
            return this.i < 3
              ? { value: ${valueExpr}, done: false }
              : { value: undefined, done: true };
          },
          return() { ${returnBody} },
        };
        const o = { [Symbol.iterator]() { return it; } };
        let s = 0;
        try {
          for (const x of o) s += x;
        } catch (e) {
          return [e.constructor.name, e.message, closed];
        }
        return ["ok", "", closed];
      }`;
    // 抛错后调用 return 一次，保留原始异常；关闭方法的异常被吞掉。
    expectVMMatchesNative(
      makeSource(`this.i++`, `closed++; return {};`),
      "f",
      [],
    );
    expectVMMatchesNative(
      makeSource(
        `({ valueOf() { throw new RangeError("toPrim"); } })`,
        `closed++; return {};`,
      ),
      "f",
      [],
    );
    expectVMMatchesNative(
      makeSource(
        `({ valueOf() { throw new RangeError("toPrim"); } })`,
        `closed++; throw new Error("close-boom");`,
      ),
      "f",
      [],
    );
    expectVMMatchesNative(
      makeSource(
        `({ valueOf() { throw new RangeError("toPrim"); } })`,
        `closed++; return 1;`,
      ),
      "f",
      [],
    );
    expectVMMatchesNative(
      makeSource(
        `({ valueOf() { throw new RangeError("toPrim"); } })`,
        `closed++;`,
      ),
      "f",
      [],
    );
  });

  it("目标槽 TDZ / const 写保护与原生一致", () => {
    expectVMMatchesNative(
      `function f() {
        let closed = 0;
        const o = {
          [Symbol.iterator]() {
            let i = 0;
            return {
              next() {
                return i < 3
                  ? { value: i++, done: false }
                  : { value: undefined, done: true };
              },
              return() { closed++; return {}; },
            };
          },
        };
        const s = 0;
        try {
          for (const x of o) s += x;
        } catch (e) {
          return [e.constructor.name, closed, s];
        }
        return ["ok", closed, s];
      }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f() {
        let closed = 0;
        const o = {
          [Symbol.iterator]() {
            let i = 0;
            return {
              next() {
                return i < 2
                  ? { value: i++, done: false }
                  : { value: undefined, done: true };
              },
              return() { closed++; return {}; },
            };
          },
        };
        try {
          for (const x of o) s += x;
        } catch (e) {
          return [e.constructor.name, closed];
        }
        let s = 0;
        return ["ok", closed];
      }`,
      "f",
      [],
    );
  });

  it("常量池扰动、序列化往返与预解码后语义不变", () => {
    const { module } = compile(SUM_SOURCE, {
      functionName: "f",
      sourceType: "script",
    });
    const args = [[1, 2, 3, 4, 5]];
    const permuted = permuteConstantPool(module, 29);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args })).toBe(
      native(SUM_SOURCE, "f", args),
    );
    expect(loopPlanKinds(module)).toContain(LOOP_PLAN_ITERATOR_FOR_OF);
  });
});
