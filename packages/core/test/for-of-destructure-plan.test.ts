/**
 * 高级语法 AOT 优化（五）：for-of / 迭代器解构程序计划。
 *
 * 覆盖：
 * - 数组快路径与迭代器慢路径的简单数组解构循环分别融合为 LOOP_PLAN kind 9 / 10；
 * - 语义与原生一致：数组 / 稀疏数组 / 字符串 / 自定义迭代器 / 生成器、内层解构
 *   迭代器协议、done 与 value 读取、IteratorClose 正常与 throw 完成、外层关闭；
 * - 循环体条件分支、Cell 帧、const / TDZ 写保护；
 * - 复杂模式（默认值 / rest / 嵌套 / 非声明目标）保持展开路径；
 * - 序列化、常量池扰动与预解码往返。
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
  LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE,
  LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE,
  LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE,
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, loopPlanKinds, native } from "./helpers.js";

const PAIRS_SOURCE = `function f(pairs) {
  let s = 0;
  for (const [a, b] of pairs) s += a * b;
  return s;
}`;

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("for-of 解构程序计划", () => {
  it("数组快路径与迭代器慢路径融合为 LOOP_PLAN kind 9 / 10", () => {
    const { module } = compile(PAIRS_SOURCE, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(PAIRS_SOURCE)).toContain("loop-plan");
    expect(loopPlanKinds(module).sort((a, b) => a - b)).toEqual([
      LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE,
      LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE,
      LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE,
    ]);
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.LOOP_PLAN)).toBe(true);
    const dis = disassemble(module);
    expect(dis).toContain("LOOP_PLAN");
  });

  it("数组 / 稀疏数组 / 字符串与自定义内部可迭代对象语义一致", () => {
    expectVMMatchesNative(PAIRS_SOURCE, "f", [
      [
        [1, 2],
        [3, 4],
        [5, 6],
      ],
    ]);
    expectVMMatchesNative(PAIRS_SOURCE, "f", [[]]);
    const sparse = new Array(3);
    sparse[0] = [2, 3];
    sparse[2] = [4, 5];
    expectVMMatchesNative(
      `function f(xs) {
        let s = 0;
        try {
          for (const [a, b] of xs) s += a * b;
        } catch (e) {
          return e.constructor.name + ":" + s;
        }
        return "ok:" + s;
      }`,
      "f",
      [sparse],
    );
    // 元素是字符串：按数组解构读取字符。
    expectVMMatchesNative(
      `function f(xs) { let s = ""; for (const [a, b] of xs) s += a + b; return s; }`,
      "f",
      [["ab", "cd"]],
    );

    const iterableOfIterables = {
      [Symbol.iterator]() {
        let i = 0;
        const rows = [[1, 2], new Set([3, 4]), [5, 6]];
        return {
          next() {
            return i < rows.length
              ? { value: rows[i++], done: false }
              : { value: undefined, done: true };
          },
        };
      },
    };
    expectVMMatchesNative(PAIRS_SOURCE, "f", [iterableOfIterables]);
    expectVMMatchesNative(
      `function f(n) {
        function* rows(m) { for (let i = 0; i < m; i++) yield [i, i + 1]; }
        let s = 0;
        for (const [a, b] of rows(n)) s += a * b;
        return s;
      }`,
      "f",
      [5],
    );
  });

  it("三个绑定、空位与循环体条件分支", () => {
    expectVMMatchesNative(
      `function f(pairs) {
        let s = "";
        for (const [a, b, c] of pairs) s += String(a) + ":" + String(b) + ":" + String(c) + "|";
        return s;
      }`,
      "f",
      [[[1, 2, 3], [4], [5, 6, 7, 8]]],
    );
    expectVMMatchesNative(
      `function f(pairs) {
        let s = 0;
        for (const [a, b] of pairs) {
          if (a > 0) s += b;
          else s -= b;
        }
        return s;
      }`,
      "f",
      [
        [
          [1, 2],
          [-3, 4],
          [5, -6],
        ],
      ],
    );
  });

  it("内层解构迭代器的关闭时机与原生一致", () => {
    const source = `function f(mode) {
      const log = [];
      let step = 0;
      function makeRow(id, count) {
        return {
          [Symbol.iterator]() {
            let i = 0;
            return {
              next() {
                log.push(id + ".next" + i);
                if (mode === "next-throw" && i === 1) throw new RangeError("next");
                if (mode === "done-throw" && i === 1) {
                  return { get done() { throw new RangeError("done"); }, value: 0 };
                }
                if (mode === "value-throw" && i === 1) {
                  return { done: false, get value() { throw new RangeError("value"); } };
                }
                if (i < count) return { value: i++, done: false };
                return { value: undefined, done: true };
              },
              return() {
                log.push(id + ".return");
                if (mode === "return-throw") throw new Error("close-boom");
                return {};
              },
            };
          },
        };
      }
      const outerItems = [makeRow("r0", 3), makeRow("r1", 1)];
      const outer = {
        [Symbol.iterator]() {
          let i = 0;
          return {
            next() {
              return i < outerItems.length
                ? { value: outerItems[i++], done: false }
                : { value: undefined, done: true };
            },
            return() {
              log.push("outer.return");
              return {};
            },
          };
        },
      };
      let s = 0;
      try {
        for (const [a] of outer) {
          log.push("body" + a);
          s += a;
          if (mode === "body-throw") throw new Error("body-boom");
          step++;
        }
      } catch (e) {
        log.push("caught:" + e.constructor.name);
      }
      return log.join(",") + "|" + s;
    }`;
    for (const mode of [
      "normal",
      "next-throw",
      "done-throw",
      "value-throw",
      "return-throw",
      "body-throw",
    ]) {
      expectVMMatchesNative(source, "f", [mode]);
    }
  });

  it("外层关闭错误在 throw 完成时被吞掉并保留原异常", () => {
    const source = `function f() {
      const log = [];
      const outer = {
        [Symbol.iterator]() {
          let i = 0;
          return {
            next() {
              return i < 2
                ? { value: [i++, { valueOf() { throw new RangeError("prim"); } }], done: false }
                : { done: true };
            },
            return() {
              log.push("outer.return");
              throw new Error("close-boom");
            },
          };
        },
      };
      try {
        let s = 0;
        for (const [a, b] of outer) s += b;
        return ["ok", s, log.join(",")];
      } catch (e) {
        return [e.constructor.name, e.message, log.join(",")];
      }
    }`;
    expectVMMatchesNative(source, "f", []);
  });

  it("const 目标 / 模式绑定写保护与原生一致", () => {
    expectVMMatchesNative(
      `function f(pairs) {
        const s = 0;
        try {
          for (const [a, b] of pairs) s += a * b;
        } catch (e) {
          return [e.constructor.name, s];
        }
        return ["ok", s];
      }`,
      "f",
      [
        [
          [1, 2],
          [3, 4],
        ],
      ],
    );
    expectVMMatchesNative(
      `function f(pairs) {
        let log = "";
        try {
          for (const [a, b] of pairs) {
            log += a;
            a = 99;
          }
        } catch (e) {
          return [e.constructor.name, log];
        }
        return ["ok", log];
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

  it("Cell 帧下仍融合并保持闭包语义", () => {
    const source = `function f(pairs) {
      let s = 0;
      const get = () => s;
      for (const [a, b] of pairs) s += a * b;
      return get() + s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(loopPlanKinds(module).sort((a, b) => a - b)).toEqual([
      LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE,
      LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE,
      LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE,
    ]);
    expectVMMatchesNative(source, "f", [
      [
        [1, 2],
        [3, 4],
      ],
    ]);
  });

  it("迭代器快路径融合为 LOOP_PLAN kind 11", () => {
    const source = `function f() {
      const target = [[1, 2], [3, 4]];
      let reads = 0;
      Object.defineProperty(target, Symbol.iterator, {
        configurable: true,
        get() {
          reads++;
          if (reads === 1) {
            return function () {
              let i = 0;
              return {
                next() {
                  return i < target.length
                    ? { value: target[i++], done: false }
                    : { value: undefined, done: true };
                },
                return() { return {}; },
              };
            };
          }
          return Array.prototype[Symbol.iterator];
        },
      });
      let s = 0;
      for (const [a, b] of target) s += a * b;
      return s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(loopPlanKinds(module)).toContain(
      LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE,
    );
    expect(irOps(source)).not.toContain("iterator-next-fast-branch");
    expectVMMatchesNative(source, "f", []);
  });

  it("复杂模式不融合但语义一致", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(xs) { let s = 0; for (const [a = 7] of xs) s += a; return s; }`,
        [[[], [5]]],
      ],
      [
        `function f(xs) { let s = 0; for (const [a, ...r] of xs) s += a + r.length; return s; }`,
        [[[1, 2, 3], [4]]],
      ],
      [
        `function f(xs) { let s = 0; for (const [[a], [b = 5]] of xs) s += a + b; return s; }`,
        [
          [
            [[1], [2]],
            [[3], [undefined]],
          ],
        ],
      ],
      [
        `function f(xs) { let s = ""; for (const { x } of xs) s += x; return s; }`,
        [[{ x: "a" }, { x: "b" }]],
      ],
    ];
    for (const [source, args] of cases) {
      expect(
        loopPlanKinds(
          compile(source, { functionName: "f", sourceType: "script" }).module,
        ),
      ).not.toContain(LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE);
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("常量池扰动、序列化往返与预解码后语义不变", () => {
    const { module } = compile(PAIRS_SOURCE, {
      functionName: "f",
      sourceType: "script",
    });
    const args = [
      [
        [1, 2],
        [3, 4],
        [5, 6],
      ],
    ];
    expect(loopPlanKinds(module).sort((a, b) => a - b)).toEqual([
      LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE,
      LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE,
      LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE,
    ]);
    const permuted = permuteConstantPool(module, 31);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args })).toBe(
      native(PAIRS_SOURCE, "f", args),
    );
  });
});
