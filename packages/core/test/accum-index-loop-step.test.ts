import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import {
  collectUsedOpcodes,
  execute,
  executeFunction,
  permuteConstantPool,
} from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * 循环步超级指令：`accum-local-index-local`（`+`）+ 唯一前驱回边块里的
 * `inc-cmp-local-prop-const`（`<`，first === index、second === base）合并为
 * 一条 `accum-index-loop-step`，字节码对应 ACCUM_INDEX_LOOP_STEP(_SHORT)。
 *
 * 这里守住三件事：该融合的形状确实合并、旧指令仍被其他循环形态保留、合并后的
 * 运行时顺序（尤其是 getter / valueOf 改写索引、const / NFE 写保护）与原生一致。
 */

function ops(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("循环步超级指令", () => {
  it("累加与回边合并成 accum-index-loop-step", () => {
    const { module } = compile(
      `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }`,
      { functionName: "f", sourceType: "script" },
    );
    expect(
      ops(
        `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }`,
      ),
    ).toContain("accum-index-loop-step");
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.ACCUM_INDEX_LOOP_STEP_SHORT)).toBe(true);
    expect(used.has(OP.ADD_ACCUMULATE_LOCAL_INDEX)).toBe(false);
    expect(used.has(OP.INC_CMP_LESS_THAN_LOCAL_PROP_SHORT)).toBe(false);
  });

  it("arguments 对象循环也走循环步超级指令", () => {
    const source = `function f() { let s = 0; for (let i = 0; i < arguments.length; i++) s += arguments[i]; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(ops(source)).toContain("accum-index-loop-step");
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.ACCUM_INDEX_LOOP_STEP_SHORT)).toBe(true);
  });

  it("不满足固定形状时保留旧指令", () => {
    for (const source of [
      `function f(arr) { let s = 0; for (let i = 0; i <= arr.length; i++) s += arr[i]; return s; }`,
      `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s -= arr[i]; return s; }`,
    ]) {
      const list = ops(source);
      expect(list).not.toContain("accum-index-loop-step");
      expect(
        list.includes("accum-local-index-local") ||
          list.includes("inc-cmp-local-prop-const"),
      ).toBe(true);
    }
  });

  it("循环体过大时短跳转升格为长跳转形态", () => {
    const padding = "s += i; ".repeat(48);
    const source = `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) { ${padding} s += arr[i]; } return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(ops(source)).toContain("accum-index-loop-step");
    expect(collectUsedOpcodes(module).has(OP.ACCUM_INDEX_LOOP_STEP)).toBe(true);
    validateModule(module);

    const permuted = permuteConstantPool(module, 13);
    const decoded = decode(serialize(permuted));
    expect(decoded.operandWidth).toBe(1);
    expect(collectUsedOpcodes(decoded).has(OP.ACCUM_INDEX_LOOP_STEP)).toBe(
      true,
    );
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    expect(predecoded.operandWidth).toBe(2);
    expect(collectUsedOpcodes(predecoded).has(OP.ACCUM_INDEX_LOOP_STEP)).toBe(
      true,
    );
    validateModule(predecoded);
    const expected = (
      new Function(`${source}; return f;`)() as (arr: number[]) => number
    )([1, 2, 3, 4]);
    expect(executeFunction(predecoded, 0, { args: [[1, 2, 3, 4]] })).toBe(
      expected,
    );
    expectVMMatchesNative(source, "f", [[1, 2, 3, 4]]);
  });

  it("常量池重排与序列化往返后语义不变", () => {
    const { module } = compile(
      `function f(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }`,
      { functionName: "f", sourceType: "script" },
    );
    const permuted = permuteConstantPool(module, 11);
    const decoded = decode(serialize(permuted));
    expect(decoded.operandWidth).toBe(1);
    expect(
      collectUsedOpcodes(decoded).has(OP.ACCUM_INDEX_LOOP_STEP_SHORT),
    ).toBe(true);
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    expect(predecoded.operandWidth).toBe(2);
    expect(
      collectUsedOpcodes(predecoded).has(OP.ACCUM_INDEX_LOOP_STEP_SHORT),
    ).toBe(true);
    validateModule(predecoded);
    expect(execute(decoded, { args: [[1, 2, 3, 4]] })).toBe(10);
    expect(executeFunction(predecoded, 0, { args: [[1, 2, 3, 4]] })).toBe(10);
  });

  it("累加目标与索引是同一槽位时语义不变", () => {
    const source = `function f(arr) { var i = 0; for (; i < arr.length; i++) i += arr[i]; return i; }`;
    expect(ops(source)).toContain("accum-index-loop-step");
    expectVMMatchesNative(source, "f", [[1, 1, 1]]);
    expectVMMatchesNative(source, "f", [[2, 3, 4, 5, 6]]);

    const getterSource = `function f() {
      let i = 0;
      const arr = { length: 4, get 0() { i = 1; return 2; }, 1: 3, 2: 4, 3: 5 };
      for (; i < arr.length; i++) i += arr[i];
      return i;
    }`;
    expect(ops(getterSource)).toContain("accum-index-loop-step");
    expectVMMatchesNative(getterSource, "f", []);
  });

  it("平坦帧函数同样使用循环步超级指令", () => {
    const source = `function f(arr, s) { var i = 0; for (; i < arr.length; i++) s += arr[i]; return s; }`;
    const { module, ir } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(
      ir.blocks.some((b) =>
        b.instructions.some((i) => i.op === "accum-index-loop-step"),
      ),
    ).toBe(true);
    expect(module.functions[0]!.flags & 1024).toBe(1024);
    expect(collectUsedOpcodes(module).has(OP.ACCUM_INDEX_LOOP_STEP_SHORT)).toBe(
      true,
    );
    expectVMMatchesNative(source, "f", [[1, 2, 3, 4], 10]);
  });

  it("语义与原生一致（getter / valueOf 改写索引、写保护、捕获）", () => {
    const cases: [string, unknown[]][] = [
      // 属性 getter 在累加读取时改写索引，随后自增必须使用改写后的值。
      [
        `function f() {
          let i = 0;
          let s = 0;
          let calls = 0;
          const arr = {
            length: 4,
            get 0() { calls++; i = 2; return 5; },
            get 1() { calls++; return 1; },
            get 2() { calls++; return 7; },
            get 3() { calls++; return 9; },
          };
          for (i = 0; i < arr.length; i++) s += arr[i];
          return [s, i, calls];
        }`,
        [],
      ],
      // valueOf 在加法过程中改写索引，自增同样必须看到改写后的索引。
      [
        `function f() {
          let i = 0;
          let s = {
            valueOf() {
              i = 3;
              return 2;
            },
          };
          const arr = { length: 5, 0: 1, 1: 2, 2: 3, 3: 4, 4: 5 };
          for (i = 0; i < arr.length; i++) s += arr[i];
          return [String(s), i];
        }`,
        [],
      ],
      // const 目标：先执行元素读取，再抛 TypeError。
      [
        `function f() {
          let calls = 0;
          const c = 1;
          const arr = {
            length: 3,
            get 0() { calls++; return 5; },
            1: 2,
            2: 3,
          };
          try { for (let i = 0; i < arr.length; i++) c += arr[i]; }
          catch (e) { return [e.constructor.name, calls]; }
        }`,
        [],
      ],
      // 元素 getter 改写 base 绑定，回边比较必须读取改写后的 base。
      [
        `function f() {
          let arr = { length: 5, 0: 1, 1: 2, 2: 3 };
          const next = { length: 2, 0: 9, 1: 8 };
          Object.defineProperty(arr, "0", {
            get() { arr = next; return 1; },
          });
          let s = 0;
          let i;
          for (i = 0; i < arr.length; i++) s += arr[i];
          return [s, i];
        }`,
        [],
      ],
      // 闭包捕获循环变量：每轮迭代保持独立绑定。
      [
        `function f(arr) {
          const gs = [];
          for (let i = 0; i < arr.length; i++) {
            gs.push(() => i);
            let s = 0;
            s += arr[i];
          }
          return gs.map((g) => g()).join(",");
        }`,
        [[1, 2, 3]],
      ],
      // 循环体内修改上界（数组在函数内构造，避免差分测试复用到已被 pop 的入参）。
      [
        `function f() {
          const arr = [1, 2, 3, 4, 5];
          let s = 0;
          for (let i = 0; i < arr.length; i++) {
            s += arr[i];
            arr.pop();
          }
          return s;
        }`,
        [],
      ],
      // 非严格命名函数表达式名称绑定：写回被静默跳过，但循环仍继续推进。
      [
        `function f(arr) {
          const g = function self(s) {
            for (let i = 0; i < arr.length; i++) self += arr[i];
            return s;
          };
          return g(7);
        }`,
        [[1, 2, 3]],
      ],
      // 严格命名函数表达式名称绑定：累加写回抛 TypeError。
      [
        `function f(arr) {
          "use strict";
          const g = function self(s) {
            for (let i = 0; i < arr.length; i++) self += arr[i];
            return s;
          };
          try { return g(7); } catch (e) { return e.constructor.name; }
        }`,
        [[1, 2, 3]],
      ],
      // BigInt 索引自增。
      [
        `function f() {
          const arr = [10n, 20n, 30n];
          let s = 0n;
          for (let i = 0n; i < arr.length; i++) s += arr[i];
          return String(s);
        }`,
        [],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
