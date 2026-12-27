import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * `*_ACCUM_LOCAL_INDEX`：索引元素累加融合（`s += arr[i]`）。
 *
 * 展开形态是 `LOAD_LOCAL_PAIR s arr; LOAD_LOCAL i; GET_PROPERTY; BINARY op;
 * STORE_LOCAL s`（5 条、13 字节），融合后一条 7 字节指令。运行时顺序
 * 必须一致：读三槽（TDZ）→ 属性读取（含 getter / ToPropertyKey / 私有校验）
 * → 算术（可能 valueOf）→ target 的 constant / fnNameBinding / tdz → 写回。
 */

function ops(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

function fusedOps(source: string): string[] {
  const { ir } = compile(source, { functionName: "f", sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions
      .filter((instruction) => instruction.op === "accum-local-index-local")
      .map((instruction) =>
        instruction.op === "accum-local-index-local"
          ? instruction.operator
          : "",
      ),
  );
}

describe("索引元素累加融合", () => {
  it("s += arr[i] 融合成 accum-local-index-local", () => {
    // `<` 的完整循环步会被进一步融合成 accum-index-loop-step（见
    // accum-index-loop-step.test.ts）；这里用 `<=` 保留单条累加指令。
    const source = `function f(arr) { let s = 0; for (let i = 0; i <= arr.length; i++) s += arr[i]; return s; }`;
    expect(ops(source)).toContain("accum-local-index-local");
    expect(fusedOps(source)).toEqual(["+"]);
  });

  it("五种算术赋值各自带上原运算符", () => {
    const cases: [string, string][] = [
      [`function f(a, i, v) { let s = a; s += v[i]; return s; }`, "+"],
      [`function f(a, i, v) { let s = a; s -= v[i]; return s; }`, "-"],
      [`function f(a, i, v) { let s = a; s *= v[i]; return s; }`, "*"],
      [`function f(a, i, v) { let s = a; s /= v[i]; return s; }`, "/"],
      [`function f(a, i, v) { let s = a; s %= v[i]; return s; }`, "%"],
    ];
    for (const [source, operator] of cases) {
      expect(fusedOps(source)).toEqual([operator]);
      expectVMMatchesNative(source, "f", [20, 1, [3, 5]]);
    }
  });

  it("结果被外层使用时不融合", () => {
    for (const source of [
      `function f(a, arr, i) { const y = (a += arr[i]); return [a, y]; }`,
      `function f(a, arr, i) { return (a += arr[i]) * 3; }`,
    ]) {
      expect(ops(source)).not.toContain("accum-local-index-local");
    }
  });

  it("索引是常量或接收者不是槽位时不融合", () => {
    for (const source of [
      `function f(a, arr) { let s = a; s += arr[1]; return s; }`,
      `function f(a, i) { let s = a; s += [3, 5][i]; return s; }`,
    ]) {
      expect(ops(source)).not.toContain("accum-local-index-local");
    }
  });

  it("语义与原生一致（getter、ToString、稀疏、异常顺序）", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }`,
        [Array.from({ length: 20 }, (_, i) => i)],
      ],
      [
        `function f(a, i, v) { let s = a; s += v[i]; return s; }`,
        ["5", 1, [2]],
      ],
      [
        `function f(a, i, v) { let s = a; s += v[i]; return s; }`,
        [
          1,
          0,
          {
            toString() {
              return "3";
            },
          },
        ],
      ],
      [
        `function f(v) { let calls = 0; let s = 1; const arr = { get 0() { calls++; return 5; } }; s += arr[0]; return [s, calls]; }`,
        [],
      ],
      [
        `function f(v) { let s = 1; const arr = null; try { s += arr[0]; } catch (e) { return e.constructor.name + ":" + s; } }`,
        [],
      ],
      // const 赋值：getter 先执行，再抛 TypeError。
      [
        `function f() {
          let calls = 0;
          const c = 1;
          const arr = { get 0() { calls++; return 5; } };
          try { c += arr[0]; } catch (e) { return e.constructor.name + ":" + calls; }
        }`,
        [],
      ],
      // valueOf 抛错时不写回。
      [
        `function f() {
          let s = { valueOf() { throw new RangeError("boom"); } };
          try { s += [3][0]; } catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
