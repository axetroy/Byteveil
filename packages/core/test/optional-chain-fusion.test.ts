/**
 * 高级语法 AOT 优化（四）：可选链 / 空值合并判空菱形融合。
 *
 * 覆盖：
 * - `OPTIONAL_GET_PROPERTY_CONST` / `NULLISH_SELECT_LOCAL` 超级指令的生成；
 * - 语义与原生逐项一致：nullish / falsy / getter 次数 / Proxy / 私有键以外的
 *   原始值接收者 / valueOf 不被调用 / TDZ / 非融合形态（`a?.b.c`、计算键）；
 * - 循环体内链式访问 + 空值合并整段编成程序计划（平坦帧与 Cell 帧），序列化、
 *   常量池扰动与预解码后仍可执行。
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
  native,
} from "./helpers.js";

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("可选链 / 空值合并判空菱形融合", () => {
  it("可选中属性读取与空值合并融合为超级指令", () => {
    const source = `function f(a) { return a?.b?.c ?? 0; }`;
    const { ir, module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = ir.blocks.flatMap((block) =>
      block.instructions.map((instruction) => instruction.op),
    );
    expect(ops).toContain("optional-get-property-const");
    expect(ops).toContain("nullish-select-local");
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.OPTIONAL_GET_PROPERTY_CONST)).toBe(true);
    expect(used.has(OP.NULLISH_SELECT_LOCAL)).toBe(true);
    const asm = disassemble(module);
    expect(asm).toContain("OPTIONAL_GET_PROPERTY_CONST");
    expect(asm).toContain("NULLISH_SELECT_LOCAL");
  });

  it("可选链与空值合并各类基值 / 回退值语义一致", () => {
    const cases: Array<[string, unknown[]]> = [
      [`function f(a) { return a?.b; }`, [null]],
      [`function f(a) { return a?.b; }`, [undefined]],
      [`function f(a) { return a?.b; }`, [0]],
      [`function f(a) { return a?.b; }`, [""]],
      [`function f(a) { return a?.b; }`, [false]],
      [`function f(a) { return a?.b; }`, [1]],
      [`function f(a) { return a?.b; }`, ["x"]],
      [`function f(a) { return a?.b; }`, [{ b: 2 }]],
      [`function f(a) { return a?.b?.c ?? 7; }`, [null]],
      [`function f(a) { return a?.b?.c ?? 7; }`, [{ b: null }]],
      [`function f(a) { return a?.b?.c ?? 7; }`, [{ b: { c: 0 } }]],
      [`function f(a) { return a?.b?.c ?? 7; }`, [{ b: { c: "" } }]],
      [`function f(a) { return a?.b?.c ?? 7; }`, [{ b: { c: false } }]],
      [`function f(a) { return a?.b?.c ?? 7; }`, [{ b: {} }]],
      [`function f(a) { return a?.b?.c ?? 7; }`, [{ b: { c: 5 } }]],
      [`function f(a) { return (a?.b ?? 0) * 2; }`, [null]],
      [`function f(a) { return (a?.b ?? 0) * 2; }`, [{ b: 21 }]],
      // 计算键与后续非可选成员访问暂不融合，但语义必须一致。
      [`function f(a, k) { return a?.[k] ?? 0; }`, [null, "x"]],
      [`function f(a, k) { return a?.[k] ?? 0; }`, [{ x: 3 }, "x"]],
      [`function f(a) { return a?.b.c ?? 0; }`, [null]],
      [`function f(a) { return a?.b.c ?? 0; }`, [{ b: { c: 3 } }]],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("getter 次数、Proxy 与 valueOf 求值语义不变", () => {
    expectVMMatchesNative(
      `function f(v) {
        let n = 0;
        const o = { get x() { n++; return v; } };
        const r = (v === null ? null : o)?.x ?? "fallback";
        return [r, n];
      }`,
      "f",
      [null],
    );
    expectVMMatchesNative(
      `function f(v) {
        let n = 0;
        const o = { get x() { n++; return v; } };
        const r = (v === null ? null : o)?.x ?? "fallback";
        return [r, n];
      }`,
      "f",
      [undefined],
    );
    for (const v of [0, "", false, 5, "str"]) {
      expectVMMatchesNative(
        `function f(v) {
          let n = 0;
          const o = { get x() { n++; return v; } };
          const r = (v === null ? null : o)?.x ?? "fallback";
          return [r, n];
        }`,
        "f",
        [v],
      );
    }
    expectVMMatchesNative(
      `function f() {
        let n = 0;
        const p = new Proxy({ a: 1 }, {
          get(t, k) { n++; return t[k]; },
        });
        const r = p?.a ?? 0;
        return [r, n];
      }`,
      "f",
      [],
    );
    // 空值合并判空不触发 ToPrimitive / valueOf。
    expectVMMatchesNative(
      `function f(a) {
        let n = 0;
        const v = { valueOf() { n++; return 1; } };
        const r = a ?? v;
        return [r === v, n];
      }`,
      "f",
      [null],
    );
    expectVMMatchesNative(
      `function f(a) {
        let n = 0;
        const v = { valueOf() { n++; return 1; } };
        const r = a ?? v;
        return [r === v, n];
      }`,
      "f",
      [0],
    );
    // 非空基值上的 getter 抛错正常传播，空值短路不读取属性。
    expectVMThrows(`function f(o) { return o?.x ?? 0; }`, "f", "RangeError", [
      {
        get x(): number {
          throw new RangeError("boom");
        },
      },
    ]);
    expectVMMatchesNative(
      `function f() {
        const o = { get x() { throw new RangeError("boom"); } };
        try { return o?.x ?? 0; } catch (e) { return e.constructor.name; }
      }`,
      "f",
      [],
    );
  });

  it("TDZ 与回退值本身不触发求值的语义一致", () => {
    expectVMMatchesNative(
      `function f() {
        const keep = () => a;
        try { return a?.b ?? 0; } catch (e) { return e.constructor.name + ":" + typeof keep; }
        let a = { b: 1 };
      }`,
      "f",
      [],
    );
    expectVMMatchesNative(
      `function f(a) {
        let n = 0;
        const get = () => { n++; return n; };
        const r = a?.b ?? get();
        return [r, n];
      }`,
      "f",
      [null],
    );
    expectVMMatchesNative(
      `function f(a) {
        let n = 0;
        const get = () => { n++; return n; };
        const r = a?.b ?? get();
        return [r, n];
      }`,
      "f",
      [{ b: 0 }],
    );
  });

  it("循环体内可选链 / 空值合并整段编成程序计划且语义一致", () => {
    const source = `function f(objs) {
      let s = 0;
      for (let i = 0; i < objs.length; i++) {
        s += objs[i]?.a ?? 0;
        s += objs[i]?.b?.c ?? 1;
      }
      return s;
    }`;
    const { ir, module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = ir.blocks.flatMap((block) =>
      block.instructions.map((instruction) => instruction.op),
    );
    expect(ops).toContain("loop-plan");
    expect(loopPlanKinds(module)).toEqual([LOOP_PLAN_PROGRAM]);
    const dis = disassemble(module);
    expect(dis).toContain("LOOP_PLAN");
    const inputs = [
      [],
      [null],
      [
        null,
        undefined,
        { a: 1, b: { c: 2 } },
        undefined,
        { a: 3 },
        { b: null },
      ],
      [{ a: 0, b: { c: 0 } }, null, { a: 5 }, { b: {} }],
    ];
    for (const input of inputs) {
      expectVMMatchesNative(source, "f", [input]);
    }
    // 循环体读取 getter 时调用次数与短路行为一致。
    const getterSource = `function f(objs) {
      let s = 0;
      let calls = 0;
      for (let i = 0; i < objs.length; i++) {
        const o = i === 0 ? { get a() { calls++; return 4; } } : null;
        s += o?.a ?? 2;
      }
      return [s, calls];
    }`;
    expectVMMatchesNative(getterSource, "f", [[0, 1, 2]]);
  });

  it("常量池扰动、序列化往返与预解码后语义不变", () => {
    const source = `function f(objs) {
      let s = 0;
      for (let i = 0; i < objs.length; i++) {
        s += objs[i]?.a ?? 0;
        s += objs[i]?.b?.c ?? 1;
      }
      return s;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const args = [
      [null, { a: 1, b: { c: 2 } }, undefined, { a: 3 }, { b: null }],
    ];
    const permuted = permuteConstantPool(module, 23);
    const decoded = decode(serialize(permuted));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args })).toBe(
      native(source, "f", args),
    );
    expectVMMatchesNative(source, "f", args);
    expect(irOps(`function f(a) { return a?.b?.c ?? 0; }`)).toContain(
      "optional-get-property-const",
    );
  });
});
