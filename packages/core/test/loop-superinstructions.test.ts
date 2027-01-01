import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import {
  collectUsedOpcodes,
  execute,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, native, runVM } from "./helpers.js";

/** 收集优化后 IR 中的指令名（按块顺序）。 */
function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("循环超级指令与块尾融合", () => {
  it("for-in 循环头走 for-in-step，并保持删除键 / 原始值 / 代理语义", () => {
    const source = `function f(obj) {
      let n = 0;
      for (const k in obj) {
        if (typeof obj[k] === "number") n += 1;
      }
      return n;
    }`;
    expect(irOps(source)).toContain("for-in-step");
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(collectUsedOpcodes(module).has(OP.FOR_IN_STEP_SHORT)).toBe(true);

    // 原始值字符串：规范要求 ToObject 后枚举索引键，不再抛 TypeError。
    const primitiveSource = `function f(s) { let n = 0; for (const k in s) n += 1; return n; }`;
    expectVMMatchesNative(primitiveSource, "f", ["ab"]);
    expect(runVM(primitiveSource, "f", ["ab"])).toBe(2);

    // 枚举过程中删除尚未访问的键。
    expectVMMatchesNative(
      `function f() {
        const o = { aa: 1, ba: 2, ca: 3 };
        let out = "";
        for (const k in o) {
          delete o.ba;
          out += k + String(o[k]);
        }
        return out;
      }`,
      "f",
    );
  });

  it("for-of 解构使用 iterator-init / step-binding / close-if-not-done", () => {
    const source = `function f(pairs) {
      let s = 0;
      for (const [a, b = 1] of pairs) s += a * b;
      return s;
    }`;
    const list = irOps(source);
    expect(list).toContain("iterator-init");
    expect(list).toContain("iterator-step-value");
    expect(list).toContain("iterator-close-if-not-done");
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.ITERATOR_INIT)).toBe(true);
    expect(used.has(OP.ITERATOR_STEP_BINDING)).toBe(true);
    expect(used.has(OP.ITERATOR_CLOSE_IF_NOT_DONE)).toBe(true);

    expectVMMatchesNative(source, "f", [
      [
        [1, 2],
        [3, 4],
        [5, 6],
      ],
    ]);
    // 空位、默认值、rest、嵌套数组与稀疏数组。
    expectVMMatchesNative(
      `function f(pairs, out) {
        let s = "";
        for (const [a = 7, , c = 9] of pairs) s += String(a) + String(c);
        return s + out;
      }`,
      "f",
      [[[undefined, 0, undefined], [1, 2, 3], []], "!"],
    );
    expectVMMatchesNative(
      `function f(pairs) {
        let s = 0;
        for (const [a, ...r] of pairs) s += a + r.length;
        return s;
      }`,
      "f",
      [[[1, 2, 3], [4]]],
    );
    expectVMMatchesNative(
      `function f(pairs) {
        let s = 0;
        for (const [[a], [b = 5]] of pairs) s += a + b;
        return s;
      }`,
      "f",
      [
        [
          [[1], [2]],
          [[3], [undefined]],
        ],
      ],
    );
  });

  it("解构迭代器关闭顺序与自定义迭代器异常语义一致", () => {
    for (const mode of [
      "normal",
      "break",
      "body-throw",
      "next-throw",
      "return-throw",
    ]) {
      expectVMMatchesNative(
        `function f(mode) {
          const log = [];
          const iterable = {
            [Symbol.iterator]() {
              let i = 0;
              return {
                next() {
                  log.push("next");
                  if (mode === "next-throw" && i === 1) throw new Error("next");
                  return i < 3 ? { value: [i++], done: false } : { done: true };
                },
                return() {
                  log.push("return");
                  if (mode === "return-throw") throw new Error("ret");
                  return {};
                },
              };
            },
          };
          try {
            for (const [a] of iterable) {
              log.push("body:" + a);
              if (mode === "break") break;
              if (mode === "body-throw") throw new Error("body");
            }
          } catch (e) {
            log.push("caught:" + e.message);
          }
          return log.join(",");
        }`,
        "f",
        [mode],
      );
    }
  });

  it("二维循环回边融合为 INC_CMP_LESS_THAN_LOCAL_INDEX_PROP", () => {
    const source = `function labeledSearch(matrix, target) {
      outer: for (let i = 0; i < matrix.length; i++) {
        for (let j = 0; j < matrix[i].length; j++) {
          if (matrix[i][j] === target) return i * 100 + j;
          if (matrix[i][j] < 0) break outer;
        }
      }
      return -1;
    }`;
    const { module } = compile(source, {
      functionName: "labeledSearch",
      sourceType: "script",
    });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.CMP_STRICT_EQUAL_INDEX_PROP_LOCAL_SHORT)).toBe(true);
    expect(used.has(OP.CMP_LESS_THAN_INDEX_PROP_CONST_SHORT)).toBe(true);
    expect(used.has(OP.INC_CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT)).toBe(true);

    const matrix = [
      [1, 2],
      [3, 4],
    ];
    expectVMMatchesNative(source, "labeledSearch", [matrix, 4]);
    expectVMMatchesNative(source, "labeledSearch", [matrix, 100]);
    expectVMMatchesNative(source, "labeledSearch", [
      [
        [1, 2],
        [3, -4],
      ],
      9,
    ]);

    // 行 / 元素读取次数必须与原生一致（融合不得跳过 getter）。
    expectVMMatchesNative(
      `function f() {
        const log = [];
        const rows = [
          [1, 2],
          [3, 4],
        ];
        const proxy = new Proxy(rows, {
          get(t, key) {
            log.push(String(key));
            return t[key];
          },
        });
        let r = -1;
        outer: for (let i = 0; i < proxy.length; i++) {
          for (let j = 0; j < proxy[i].length; j++) {
            if (proxy[i][j] === 4) { r = i * 10 + j; break outer; }
          }
        }
        return [r, log.join(",")];
      }`,
      "f",
    );

    // <= 版本与行长度在循环中被修改的情况。
    expectVMMatchesNative(
      `function f() {
        const a = [[1, 2, 3], [4]];
        let n = 0;
        for (let i = 0; i <= a.length; i++) {
          if (i === 1) a.length = 3;
          for (let j = 0; j <= (a[i] || []).length; j++) n += j;
        }
        return n;
      }`,
      "f",
    );
  });

  it("常量池重排、序列化、解码与预解码往返保持语义", () => {
    const source = `function f(obj, pairs) {
      let n = 0;
      for (const k in obj) if (typeof obj[k] === "number") n += 1;
      for (const [a, b] of pairs) n += a * b;
      return n;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    validateModule(module);
    const expected = native(source, "f", [
      { a: 1, b: "x", c: 2 },
      [
        [2, 3],
        [4, 5],
      ],
    ]);

    const permuted = permuteConstantPool(module, 17);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    expect(
      execute(decoded, {
        args: [
          { a: 1, b: "x", c: 2 },
          [
            [2, 3],
            [4, 5],
          ],
        ],
      }),
    ).toBe(expected);

    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(
      executeFunction(predecoded, 0, {
        args: [
          { a: 1, b: "x", c: 2 },
          [
            [2, 3],
            [4, 5],
          ],
        ],
      }),
    ).toBe(expected);
  });

  it("循环体过大时回边融合仍可正常构建、校验与执行", () => {
    const padding = "n += 0; ".repeat(48);
    const source = `function f(matrix, target) {
      let n = 0;
      outer: for (let i = 0; i < matrix.length; i++) {
        for (let j = 0; j < matrix[i].length; j++) {
          ${padding}
          n += matrix[i][j];
          if (matrix[i][j] === target) break outer;
        }
      }
      return n;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.INC_CMP_LESS_THAN_LOCAL_INDEX_PROP)).toBe(true);
    validateModule(module);
    const predecoded = predecodeModule(decode(serialize(module)));
    validateModule(predecoded);
    expectVMMatchesNative(source, "f", [
      [
        [1, 2],
        [3, 4],
      ],
      3,
    ]);
  });
});
