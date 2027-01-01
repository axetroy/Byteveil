/**
 * 对象字段数组循环与 for-of 表达式体进入 LOOP_PLAN 的差分回归测试。
 *
 * 覆盖：
 * - `for (let i = 0; i < o.arr.length; i++) s += o.arr[i]`：`o.arr.length`
 *   两级属性链上界进入程序计划（bound kind prop-chain），求值顺序 / getter /
 *   TDZ / `<=` / 平坦帧 / 序列化预解码往返；
 * - `for (const x of arr) s += x * x` 等纯表达式循环体：数组快路径、迭代器
 *   慢路径与快迭代器分支分别编成表达式体程序计划，闭包 / const / iterator
 *   close / next getter 读取次数与原生一致；
 * - 含调用或跳出循环等无法线性化的循环体保持原有展开路径。
 */
import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import {
  LOOP_PLAN_ARRAY_FOR_OF_PROGRAM,
  LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM,
  LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM,
  LOOP_PLAN_PROGRAM,
  collectUsedOpcodes,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import {
  expectVMMatchesNative,
  expectVMThrows,
  loopPlanKinds,
} from "./helpers.js";

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("对象字段数组循环进入 LOOP_PLAN", () => {
  it("o.arr.length 上界与 o.arr[i] 循环体融合成程序计划", () => {
    const source = `function f(o) {
      let s = 0;
      for (let i = 0; i < o.arr.length; i++) s += o.arr[i];
      return s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("loop-plan");
    expect(loopPlanKinds(module)).toEqual([LOOP_PLAN_PROGRAM]);
    expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
    // 计划 JSON 内联第二级键（length），常量池扰动不失效。
    const plan = module.constants.find(
      (value) => typeof value === "string" && value.startsWith('{"k":'),
    );
    expect(typeof plan).toBe("string");
    expect(JSON.parse(plan as string)).toMatchObject({
      k: LOOP_PLAN_PROGRAM,
      p: 1,
    });
    for (const o of [{ arr: [1, 2, 3, 4] }, { arr: [] }, { arr: ["a", "b"] }]) {
      expectVMMatchesNative(source, "f", [o]);
    }
    expectVMThrows(source, "f", "TypeError", [{ arr: null }]);
    expectVMThrows(source, "f", "TypeError", [{}]);
  });

  it("对象字段数组循环的求值顺序、getter 与 TDZ 与原生一致", () => {
    const cases: [string, unknown[]][] = [
      [
        // getter 每次条件检查都重新读取，length 变化即时生效。
        `function f() {
          const log = [];
          const arr = [1, 2, 3];
          const o = {
            get arr() {
              log.push("g");
              if (arr.length < 5) arr.push(arr.length + 1);
              return arr;
            },
          };
          let s = 0;
          for (let i = 0; i < o.arr.length; i++) s += o.arr[i];
          return [s, arr.length, log.length];
        }`,
        [],
      ],
      [
        // 条件左侧 i 先求值，随后 getter 改写 i 只影响下一轮循环体。
        `function f() {
          const log = [];
          const o = {
            get arr() {
              log.push("g");
              return [10, 20, 30];
            },
          };
          let s = 0;
          for (let i = 0; i < o.arr.length; i++) {
            if (i === 1) log.push("one");
            s += i;
          }
          return [s, log.join(",")];
        }`,
        [],
      ],
      [
        // 循环体内改写索引与累加目标。
        `function f() {
          const o = { arr: [1, 2, 3, 4] };
          let s = 0;
          for (let i = 0; i < o.arr.length; i++) {
            o.arr[i] += 1;
            s += o.arr[i];
            if (i === 0) i++;
          }
          return [s, o.arr.join(",")];
        }`,
        [],
      ],
      [
        // <= 上界同样进入计划。
        `function f(o) {
          let s = 0;
          for (let i = 0; i <= o.arr.length; i++) s += i;
          return s;
        }`,
        [{ arr: [1, 2, 3] }],
      ],
      [
        // 复杂循环体（分支、嵌套循环体、continue）仍按原语义执行。
        `function f(o) {
          let s = 0;
          for (let i = 0; i < o.arr.length; i++) {
            const v = o.arr[i];
            if (v % 2 === 0) continue;
            for (let j = 0; j < 2; j++) s += v + j;
          }
          return s;
        }`,
        [{ arr: [1, 2, 3, 4, 5] }],
      ],
      [
        // 循环变量 TDZ 或对象槽 TDZ。
        `function f() {
          const keep = () => o;
          try {
            for (let i = 0; i < o.arr.length; i++) {}
          } catch (e) {
            return e.constructor.name + ":" + typeof keep;
          }
          let o = { arr: [1] };
        }`,
        [],
      ],
      [
        // 含函数调用（不可进程序计划）的循环体保持展开路径。
        `function f(o, side) {
          let s = 0;
          for (let i = 0; i < o.arr.length; i++) {
            side(i);
            s += o.arr[i];
          }
          return s;
        }`,
        [{ arr: [1, 2, 3] }, () => {}],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("对象字段数组循环计划平坦帧与常量池扰动 / 预解码往返", () => {
    const flatSource = `function f(o) {
      var s = 0;
      for (var i = 0; i < o.arr.length; i++) s += o.arr[i];
      return s;
    }`;
    const flat = compile(flatSource, {
      functionName: "f",
      sourceType: "script",
    });
    expect(flat.module.functions[0]!.flags & 1024).toBe(1024);
    expect(loopPlanKinds(flat.module)).toEqual([LOOP_PLAN_PROGRAM]);
    expectVMMatchesNative(flatSource, "f", [{ arr: [2, 3, 4] }]);

    const { module } = compile(
      `function f(o) {
        let s = 0;
        for (let i = 0; i < o.arr.length; i++) s += o.arr[i];
        return s;
      }`,
      { functionName: "f", sourceType: "script" },
    );
    const permuted = permuteConstantPool(module, 41);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const args = [{ arr: [5, 6, 7] }];
    const native = new Function(
      `return function f(o) { let s = 0; for (let i = 0; i < o.arr.length; i++) s += o.arr[i]; return s; };`,
    )();
    expect(executeFunction(decoded, 0, { args })).toBe(native(...args));
    expect(executeFunction(predecoded, 0, { args })).toBe(native(...args));
  });
});

describe("for-of 表达式体程序计划", () => {
  it("s += x*x 等表达式体在数组 / 迭代器路径均融合为程序计划", () => {
    const bodies = [
      "s += x * x",
      "s += x * x + 1",
      "s += x * 2",
      "s -= x",
      "s += x + 1",
    ];
    for (const body of bodies) {
      const source = `function f(src) {
        let s = 0;
        for (const x of src) { ${body}; }
        return s;
      }`;
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(irOps(source)).toContain("loop-plan");
      const kinds = loopPlanKinds(module);
      expect(kinds).toContain(LOOP_PLAN_ARRAY_FOR_OF_PROGRAM);
      expect(kinds).toContain(LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM);
      expect(kinds).toContain(LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM);
      expect(collectUsedOpcodes(module).has(OP.LOOP_PLAN)).toBe(true);
      expectVMMatchesNative(source, "f", [[1, 2, 3, 4]]);
      expectVMMatchesNative(source, "f", [[]]);
      expectVMMatchesNative(source, "f", [["ab"]]);
      const sparse: unknown[] = [];
      sparse[0] = 2;
      sparse[2] = 4;
      expectVMMatchesNative(source, "f", [sparse]);
      const custom = {
        [Symbol.iterator]() {
          let i = 0;
          return {
            next() {
              return i < 3
                ? { value: ++i, done: false }
                : { value: undefined, done: true };
            },
          };
        },
      };
      expectVMMatchesNative(source, "f", [custom]);
      expectVMMatchesNative(source, "f", [new Set([2, 3])]);
      expectVMMatchesNative(
        `function f(n) {
          function* g(m) { for (let i = 0; i < m; i++) yield i; }
          let s = 0;
          for (const x of g(n)) { ${body}; }
          return s;
        }`,
        "f",
        [5],
      );
    }
  });

  it("for-of 表达式体保持 const 写保护、字符串拼接与循环变量赋值语义", () => {
    expectVMMatchesNative(
      `function f(arr) {
        let s = 0;
        for (let x of arr) {
          x = x + 1;
          s += x * x;
        }
        return s;
      }`,
      "f",
      [[1, 2, 3]],
    );
    expectVMMatchesNative(
      `function f(src) {
        let s = "";
        for (const x of src) s += x + "x";
        return s;
      }`,
      "f",
      [["a", "b"]],
    );
    const constAssign = `function f(src) {
      for (const x of src) {
        x = 1;
      }
      return 0;
    }`;
    expectVMThrows(constAssign, "f", "TypeError", [[1, 2]]);
    // 值位置表达式体与 continue。
    expectVMMatchesNative(
      `function f(src) {
        let s = 0;
        let t = 0;
        for (const x of src) {
          if (x === 1) continue;
          t = (s += x * x);
        }
        return [s, t];
      }`,
      "f",
      [[1, 2, 3]],
    );
    // 含 break 的循环体无法线性化，保持原有路径且语义一致。
    const breakSource = `function f(src) {
      let s = 0;
      for (const x of src) {
        s += x * x;
        if (x === 2) break;
      }
      return s;
    }`;
    expectVMMatchesNative(breakSource, "f", [[1, 2, 3]]);
    const breakModule = compile(breakSource, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(breakSource)).not.toContain("loop-plan");
    expect(collectUsedOpcodes(breakModule.module).has(OP.LOOP_PLAN)).toBe(
      false,
    );
  });

  it("for-of 表达式体的迭代器关闭、next getter 与异常语义与原生一致", () => {
    expectVMMatchesNative(
      `function f(src) {
        let closed = 0;
        const it = src[Symbol.iterator];
        const wrapped = {
          [Symbol.iterator]() {
            const inner = it.call(src);
            const origReturn = inner.return;
            if (origReturn) {
              inner.return = () => {
                closed++;
                return origReturn.call(inner);
              };
            }
            return inner;
          },
        };
        let s = 0;
        try {
          for (const x of wrapped) {
            s += x * x;
            if (x === 2) throw new RangeError("boom");
          }
        } catch (e) {
          return [s, e.constructor.name, closed];
        }
        return [s, "none", closed];
      }`,
      "f",
      [
        {
          [Symbol.iterator]() {
            let i = 0;
            return {
              next() {
                return i < 4
                  ? { value: ++i, done: false }
                  : { value: undefined, done: true };
              },
              return() {
                return {};
              },
            };
          },
        },
      ],
    );
    expectVMMatchesNative(
      `function f() {
        let reads = 0;
        let i = 0;
        const nextFn = () => i < 3
          ? { value: ++i, done: false }
          : { value: undefined, done: true };
        const it = {
          get next() {
            reads++;
            return nextFn;
          },
        };
        let s = 0;
        for (const x of { [Symbol.iterator]() { return it; } }) s += x * x;
        return [s, reads];
      }`,
      "f",
      [],
    );
    // next 抛错与结果非对象不触发 IteratorClose，且错误原样传播。
    expectVMMatchesNative(
      `function f(src) {
        let closed = 0;
        try {
          for (const x of src) {
            closed += x * x;
          }
        } catch (e) {
          return [closed, e.constructor.name];
        }
      }`,
      "f",
      [
        {
          [Symbol.iterator]() {
            return {
              next() {
                throw new TypeError("next-fail");
              },
              return() {
                throw new Error("must-not-close");
              },
            };
          },
        },
      ],
    );
    expectVMMatchesNative(
      `function f(src) {
        try {
          for (const x of src) x * x;
        } catch (e) {
          return e.constructor.name;
        }
      }`,
      "f",
      [
        {
          [Symbol.iterator]() {
            return { next: () => 1 };
          },
        },
      ],
    );
  });

  it("for-of 表达式体计划序列化 / 预解码与平坦帧语义不变", () => {
    const flatSource = `function f(arr) {
      var s = 0;
      for (var x of arr) s += x * x;
      return s;
    }`;
    const flat = compile(flatSource, {
      functionName: "f",
      sourceType: "script",
    });
    expect(loopPlanKinds(flat.module)).toContain(
      LOOP_PLAN_ARRAY_FOR_OF_PROGRAM,
    );
    expectVMMatchesNative(flatSource, "f", [[1, 2, 3]]);

    const source = `function f(arr) {
      let s = 0;
      for (const x of arr) s += x * x;
      return s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const permuted = permuteConstantPool(module, 19);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    const args = [[2, 3, 4]];
    const native = new Function(`${source}\nreturn f;`)() as (
      ...a: unknown[]
    ) => unknown;
    expect(executeFunction(decoded, 0, { args })).toBe(native(...args));
    expect(executeFunction(predecoded, 0, { args })).toBe(native(...args));
  });
});
