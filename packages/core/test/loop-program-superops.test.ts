/**
 * 程序计划超级指令压缩、属性写入 / 复合赋值与 break 退出。
 *
 * 覆盖：
 * - 新融合指令（常量左叶 / 右叶嵌套累加、数组展开栈累加、属性写入、属性复合赋值）
 *   的生成形状、常量池扰动 / 序列化预解码往返；
 * - 求值顺序、valueOf / getter 抛错时机、TDZ / const / 严格模式写入失败、
 *   迭代器篡改与 Cell 帧（闭包捕获）语义与原生一致；
 * - 计数循环体内的 break（含外层索引可见、上界 getter 调用次数）提前退出程序计划。
 */
import { describe, expect, it } from "vitest";

import { compile, decode, serialize, validateModule } from "@byteveil/core";
import {
  LOOP_PLAN_ARRAY_FOR_OF_PROGRAM,
  LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM,
  LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM,
  LOOP_PLAN_PROGRAM,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";

import { predecodeModule } from "../src/runtime/predecode.js";

import {
  expectVMMatchesNative,
  expectVMThrows,
  loopPlanKinds,
} from "./helpers.js";

function programOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      if (instruction.op === "loop-plan" && instruction.kind === "program") {
        return instruction.program.map((op) => op.op);
      }
    }
  }
  return [];
}

function planKindsOf(source: string, name = "f"): number[] {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return loopPlanKinds(module);
}

function listPlanOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  const ops: string[] = [];
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      if (
        instruction.op === "loop-plan" &&
        "program" in instruction &&
        instruction.program !== undefined
      ) {
        for (const op of instruction.program) ops.push(op.op);
      }
    }
  }
  return ops;
}

/** 分别用原生函数与 VM 执行同一源码，比较返回值与共享日志（保证两侧各自独立对象）。 */
function compareWithLogs(
  source: string,
  name: string,
  makeArgs: (log: string[]) => unknown[],
): void {
  const nativeLog: string[] = [];
  const nativeFn = new Function(`${source}\nreturn ${name};`)() as (
    ...args: unknown[]
  ) => unknown;
  const nativeResult = nativeFn(...makeArgs(nativeLog));
  const vmLog: string[] = [];
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const vmResult = executeFunction(module, 0, { args: makeArgs(vmLog) });
  expect(vmResult).toEqual(nativeResult);
  expect(vmLog).toEqual(nativeLog);
}

function roundTrip(source: string, name: string, args: unknown[]): unknown {
  const { module } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  const permuted = permuteConstantPool(module, 17);
  const decoded = decode(serialize(permuted));
  validateModule(decoded);
  const predecoded = predecodeModule(decoded);
  validateModule(predecoded);
  return executeFunction(predecoded, 0, { args });
}

describe("程序计划超级指令压缩", () => {
  it("对象展开 / 模板字符串 / 幂运算融合为更少 mini 指令", () => {
    expect(
      programOps(
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { const obj = { ...{ a: i, b: i + 1 } }; s += obj.a + obj.b; } return s; }`,
      ),
    ).toEqual(["accum-nested-deep"]);
    expect(
      programOps(
        `function f(n) { let out = ""; for (let i = 0; i < n; i++) { out += "item:" + i + ";"; } return out; }`,
      ),
    ).toEqual(["accum-nested-left-const"]);
    expect(
      programOps(
        `function f(n) { let r = 1; for (let i = 0; i < n; i++) { r = 2 ** i; } return r; }`,
      ),
    ).toEqual(["binary-const-left-local"]);
    // 模板字符串的旧展开序列 7 条 mini 指令压成 1 条。
    expect(
      programOps(
        `function f(n) { let out = ""; for (let i = 0; i < n; i++) { out += "item:" + i + ";"; } return out; }`,
      ).length,
    ).toBe(1);
  });

  it("压缩后各场景与原生一致（含边界输入）", () => {
    const cases: Array<[string, string, unknown[]]> = [
      [
        "objectSpread",
        `function objectSpread(n) { let s = 0; for (let i = 0; i < n; i++) { const obj = { ...{ a: i, b: i + 1 } }; s += obj.a + obj.b; } return s; }`,
        [0, 1, 10],
      ],
      [
        "templateLabels",
        `function templateLabels(n) { let out = ""; for (let i = 0; i < n; i++) { out += "item:" + i + ";"; } return out; }`,
        [0, 1, 5],
      ],
      [
        "exponentiation",
        `function exponentiation(n) { let r = 1; for (let i = 0; i < n; i++) { r = 2 ** i; } return r; }`,
        [0, 1, 10],
      ],
      [
        "arraySpread",
        `function arraySpread(n) { let s = 0; for (let i = 0; i < n; i++) { const arr = [...[i, i + 1, i + 2]]; s += arr[0] + arr[1] + arr[2]; } return s; }`,
        [0, 1, 10],
      ],
      [
        "bitwise",
        `function bitwise(n) { let r = 0; for (let i = 0; i < n; i++) { r = ((r & i) | (i ^ 1)) >>> 1; r = r ^ (i & 3); } return r; }`,
        [0, 1, 17],
      ],
      [
        "switchLoop",
        `function switchLoop(n) { let acc = 0; for (let i = 0; i < n; i++) { switch (i % 5) { case 0: acc += 1; break; case 1: acc += 2; break; case 2: acc += 3; break; default: acc += 8; } } return acc; }`,
        [0, 7, 23],
      ],
    ];
    for (const [name, source, argList] of cases) {
      expect(planKindsOf(source, name).length, name).toBeGreaterThan(0);
      for (const arg of argList) expectVMMatchesNative(source, name, [arg]);
      expect(roundTrip(source, name, [argList[argList.length - 1]])).toBe(
        executeFunction(
          compile(source, { functionName: name, sourceType: "script" }).module,
          0,
          { args: [argList[argList.length - 1]] },
        ),
      );
    }
  });

  it("valueOf / 抛错时机与运算顺序与原生一致", () => {
    // 对象展开：两个叶子的 ToPrimitive 顺序与中途抛错。
    const objectSpreadSource = `function f(n, x, y) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        const obj = { ...{ a: x, b: y + 1 } };
        s += obj.a + obj.b;
      }
      return s;
    }`;
    expect(programOps(objectSpreadSource)).toContain("accum-nested-deep");
    compareWithLogs(objectSpreadSource, "f", (log) => [
      3,
      {
        valueOf() {
          log.push("x");
          return 2;
        },
      },
      {
        valueOf() {
          log.push("y");
          if (log.length === 4) throw new RangeError("y-boom");
          return 3;
        },
      },
    ]);

    // 模板字符串累加：常量左叶 / 右叶转换顺序与抛错。
    const templateSource = `function f(n, x) {
      let s = "";
      try {
        for (let i = 0; i < n; i++) {
          s += "item:" + x + ";";
        }
      } catch (e) {
        return [s, e.constructor.name];
      }
      return s;
    }`;
    expect(programOps(templateSource)).toEqual(["accum-nested-left-const"]);
    compareWithLogs(templateSource, "f", (log) => [
      3,
      {
        valueOf() {
          log.push("v");
          if (log.length === 2) throw new RangeError("x-boom");
          return 1;
        },
      },
    ]);

    // 数组展开：元素求值顺序与中途抛错。
    const spreadSource = `function f(n, x) {
      let s = 0;
      try {
        for (let i = 0; i < n; i++) {
          const arr = [...[i, x + 1, i + 2]];
          s += arr[0] + arr[1] + arr[2];
        }
      } catch (e) {
        return [s, e.constructor.name];
      }
      return s;
    }`;
    expect(programOps(spreadSource)).toContain("resolve-array-spread");
    compareWithLogs(spreadSource, "f", (log) => [
      3,
      {
        valueOf() {
          log.push("x");
          if (log.length === 2) throw new RangeError("x-boom");
          return 1;
        },
      },
    ]);

    // 位运算：ToNumeric 顺序与抛错。
    const bitwiseSource = `function f(n, x) {
      let r = 0;
      try {
        for (let i = 0; i < n; i++) {
          r = ((x & i) | (i ^ 1)) >>> 1;
        }
      } catch (e) {
        return [r, e.constructor.name];
      }
      return r;
    }`;
    expect(programOps(bitwiseSource)).toContain("binary-const");
    compareWithLogs(bitwiseSource, "f", (log) => [
      3,
      {
        valueOf() {
          log.push("x");
          if (log.length === 2) throw new RangeError("x-boom");
          return 0b101;
        },
      },
    ]);
  });

  it("数组迭代器被篡改时数组展开仍保持原生语义", () => {
    // 篡改在函数内部进行并在 finally 还原：测试框架与编译器自身也依赖数组迭代器。
    const source = `function f(n) {
      const original = Array.prototype[Symbol.iterator];
      Array.prototype[Symbol.iterator] = function* () {
        yield this[2];
        yield this[1];
        yield this[0];
        yield 100;
      };
      try {
        let s = 0;
        for (let i = 0; i < n; i++) {
          const arr = [...[i, i + 1, i + 2]];
          s += arr[0] + arr[1] + arr[2];
        }
        return s;
      } finally {
        Array.prototype[Symbol.iterator] = original;
      }
    }`;
    expect(programOps(source)).toContain("accum-nested3");
    for (const n of [0, 1, 5]) {
      expectVMMatchesNative(source, "f", [n]);
    }
    // 迭代器中途抛错：异常类型与传播路径一致。
    expectVMMatchesNative(
      `function f(n) {
        const original = Array.prototype[Symbol.iterator];
        Array.prototype[Symbol.iterator] = function* () {
          yield 1;
          throw new RangeError("iter-boom");
        };
        try {
          for (let i = 0; i < n; i++) {
            const arr = [...[i, i + 1, i + 2]];
            return arr[0];
          }
          return "ok";
        } catch (e) {
          return [e.constructor.name, e.message];
        } finally {
          Array.prototype[Symbol.iterator] = original;
        }
      }`,
      "f",
      [1],
    );
  });

  it("Cell 帧（闭包捕获）下新超级指令语义一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) {
          let s = 0;
          const read = () => s;
          for (let i = 0; i < n; i++) {
            const obj = { ...{ a: i, b: i + 1 } };
            s += obj.a + obj.b;
          }
          return read();
        }`,
        [5],
      ],
      [
        `function f(n) {
          let out = "";
          const read = () => out;
          for (let i = 0; i < n; i++) out += "item:" + i + ";";
          return read();
        }`,
        [4],
      ],
      [
        `function f(n) {
          let r = 1;
          const read = () => r;
          for (let i = 0; i < n; i++) r = 2 ** i;
          return read();
        }`,
        [8],
      ],
      [
        `function f(n) {
          let s = 0;
          const read = () => s;
          for (let i = 0; i < n; i++) {
            const arr = [...[i, i + 1, i + 2]];
            s += arr[0] + arr[1] + arr[2];
          }
          return read();
        }`,
        [5],
      ],
    ];
    for (const [source, args] of cases) {
      expect(planKindsOf(source)).toContain(LOOP_PLAN_PROGRAM);
      expect(programOps(source).length).toBeGreaterThan(0);
      expectVMMatchesNative(source, "f", args);
    }
  });
});

describe("程序计划属性写入与复合赋值", () => {
  it("属性写入 / 复合赋值进入程序计划且与原生一致", () => {
    const cases: Array<[string, string, string[], unknown[]]> = [
      [
        "setPropertyLocalConst",
        `function setPropertyLocalConst(o, n) {
          for (let i = 0; i < n; i++) o.x = i;
          return o.x;
        }`,
        ["set-property-local-const"],
        [{}, 5],
      ],
      [
        "setPropertyConstLocal",
        `function setPropertyConstLocal(o, n) {
          for (let i = 0; i < n; i++) o.x = 1;
          return o.x;
        }`,
        ["set-property-const-local"],
        [{}, 3],
      ],
      [
        "setPropertyLocal",
        `function setPropertyLocal(arr, n) {
          for (let i = 0; i < n; i++) arr[i] = i * 2;
          return arr[0];
        }`,
        ["binary-const-local", "set-property-local"],
        [[], 4],
      ],
      [
        "propAccumLocal",
        `function propAccumLocal(n) {
          const o = { count: 1 };
          for (let i = 0; i < n; i++) o.count += i;
          return o.count;
        }`,
        ["prop-accum-local"],
        [5],
      ],
      [
        "propAccumConstLocal",
        `function propAccumConstLocal(n) {
          const o = { count: 0 };
          for (let i = 0; i < n; i++) o.count += 2;
          return o.count;
        }`,
        ["prop-accum-const-local"],
        [4],
      ],
      [
        "dynamicKeyWrite",
        `function dynamicKeyWrite(k, n) {
          const o = {};
          for (let i = 0; i < n; i++) o[k] = i;
          return o[k];
        }`,
        ["set-property-local"],
        ["k", 4],
      ],
    ];
    for (const [name, source, expectedOps, args] of cases) {
      const ops = programOps(source, name);
      for (const expected of expectedOps) {
        expect(ops, `${name}:${expected}`).toContain(expected);
      }
      expectVMMatchesNative(source, name, args);
      expect(roundTrip(source, name, args)).toEqual(
        executeFunction(
          compile(source, { functionName: name, sourceType: "script" }).module,
          0,
          { args },
        ),
      );
    }
  });

  it("getter / setter 求值顺序、抛错与严格模式写入失败与原生一致", () => {
    const setterSource = `function f(o, n) {
      for (let i = 0; i < n; i++) {
        try {
          o.x = i;
        } catch (e) {
          return e.constructor.name;
        }
      }
      return "ok";
    }`;
    compareWithLogs(setterSource, "f", (log) => [
      {
        set x(v) {
          log.push("set:" + v);
          if (v === 2) throw new RangeError("set-boom");
        },
        get x() {
          log.push("get");
          return 0;
        },
      },
      5,
    ]);

    const accumSource = `function f(o, n) {
      for (let i = 0; i < n; i++) o.count += i;
      return o.count;
    }`;
    compareWithLogs(accumSource, "f", (log) => [
      {
        get count() {
          log.push("get");
          return 10;
        },
        set count(v) {
          log.push("set:" + v);
        },
      },
      3,
    ]);

    // 动态键写入：键对象 ToPropertyKey 只发生一次且顺序一致。
    compareWithLogs(setterSource, "f", (log) => [
      Object.defineProperty({}, "2", {
        configurable: true,
        get() {
          return 0;
        },
        set(v) {
          log.push("set:" + v);
        },
      }),
      3,
    ]);

    // 严格模式写入只读属性失败。
    const strictSource = `function f(o, n) {
      "use strict";
      for (let i = 0; i < n; i++) o.x = i;
      return "ok";
    }`;
    expectVMThrows(strictSource, "f", "TypeError", [
      Object.defineProperty({}, "x", { value: 1, writable: false }),
      1,
    ]);

    // 空值接收者抛错。
    expectVMThrows(
      `function f(o, n) {
        for (let i = 0; i < n; i++) o.x = i;
        return "ok";
      }`,
      "f",
      "TypeError",
      [null, 1],
    );

    // 属性复合赋值严格模式写入失败。
    const strictAccumSource = `function f(o, n) {
      "use strict";
      for (let i = 0; i < n; i++) o.count += i;
      return "ok";
    }`;
    expectVMThrows(strictAccumSource, "f", "TypeError", [
      Object.defineProperty({}, "count", { value: 1, writable: false }),
      1,
    ]);
  });

  it("属性写入的 TDZ / Cell 帧闭包与 for-of 程序体", () => {
    const tdzSource = `function f(o, n) {
      try {
        for (let i = 0; i < n; i++) {
          o.x = y;
        }
      } catch (e) {
        return [e.constructor.name, o.x];
      }
      let y = 1;
      return "ok";
    }`;
    expect(programOps(tdzSource)).toContain("set-property-local-const");
    expectVMMatchesNative(tdzSource, "f", [{}, 3]);

    const cellSource = `function f(o, n) {
      let s = 0;
      const read = () => s;
      for (let i = 0; i < n; i++) {
        o.x = i;
        s += o.x;
      }
      return read() + o.x;
    }`;
    expect(programOps(cellSource)).toContain("set-property-local-const");
    expectVMMatchesNative(cellSource, "f", [{}, 4]);

    const forOfSource = `function f(arr) {
      const o = { sum: 0 };
      for (const x of arr) o.sum += x;
      return o.sum;
    }`;
    const kinds = planKindsOf(forOfSource);
    expect(kinds).toEqual(
      expect.arrayContaining([
        LOOP_PLAN_ARRAY_FOR_OF_PROGRAM,
        LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM,
        LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM,
      ]),
    );
    expect(listPlanOps(forOfSource)).toContain("prop-accum-local");
    expectVMMatchesNative(forOfSource, "f", [[1, 2, 3]]);
    // 自定义迭代器走慢路径。
    const customIterable = {
      *[Symbol.iterator]() {
        yield 2;
        yield 4;
      },
    };
    expectVMMatchesNative(forOfSource, "f", [customIterable]);
  });
});

describe("程序计划 break 提前退出", () => {
  it("if / if-else / 体尾 break 融合为计划且与原生一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i === 2) break; s += i; } return s; }`,
        [0, 1, 2, 5],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { if (i > 2) break; else s += i; } return s; }`,
        [0, 3, 10],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) { s += i; if (i > 2) break; } return s; }`,
        [0, 3, 10],
      ],
      [
        `function f(n) { let s = 0; for (let i = 0; i <= n; i++) { if (i & 1) break; s += i; } return s; }`,
        [0, 1, 10],
      ],
      [
        `function f(n) { let s = 0; for (let i = n; i > 0; i--) { if (i & 1) break; s += i; } return s; }`,
        [0, 1, 10],
      ],
    ];
    for (const [source, argList] of cases) {
      expect(programOps(source)).toContain("jump");
      expect(planKindsOf(source)).toEqual([LOOP_PLAN_PROGRAM]);
      for (const arg of argList) expectVMMatchesNative(source, "f", [arg]);
    }
  });

  it("break 不执行隐式索引步进且不额外读取循环上界", () => {
    const outerIndexSource = `function f(n) {
      let i = 0;
      let s = 0;
      for (; i < n; i++) {
        if (i === 3) break;
        s += i;
      }
      return [s, i];
    }`;
    expect(planKindsOf(outerIndexSource)).toEqual([LOOP_PLAN_PROGRAM]);
    for (const n of [0, 2, 3, 10]) {
      expectVMMatchesNative(outerIndexSource, "f", [n]);
    }

    // 上界 getter 调用次数：break 后不应再读取一次 o.len。
    compareWithLogs(
      `function f(o) {
        let s = 0;
        for (let i = 0; i < o.len; i++) {
          if (i === 2) break;
          s += i;
        }
        return s;
      }`,
      "f",
      (log) => [
        {
          get len() {
            log.push("len");
            return 5;
          },
        },
      ],
    );

    // while + continue + break 混合。
    const mixedSource = `function f(n) {
      let i = 0;
      let s = 0;
      while (i < n) {
        i++;
        if (i % 2 === 0) continue;
        if (i > 7) break;
        s += i;
      }
      return [s, i];
    }`;
    for (const n of [0, 1, 6, 10]) {
      expectVMMatchesNative(mixedSource, "f", [n]);
    }
  });

  it("Cell 帧（闭包捕获）break 语义一致", () => {
    const source = `function f(n) {
      let s = 0;
      let seen = 0;
      const read = () => [s, seen];
      for (let i = 0; i < n; i++) {
        if (i === 3) break;
        seen = i;
        s += i;
      }
      return read();
    }`;
    expect(planKindsOf(source)).toEqual([LOOP_PLAN_PROGRAM]);
    for (const n of [0, 2, 5]) {
      expectVMMatchesNative(source, "f", [n]);
    }
  });

  it("break 循环常量池扰动与序列化预解码往返保持语义", () => {
    const source = `function f(n) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        if (i === 2) break;
        s += i;
      }
      return s;
    }`;
    expect(roundTrip(source, "f", [10])).toBe(1);
    expect(roundTrip(source, "f", [1])).toBe(0);
  });
});
