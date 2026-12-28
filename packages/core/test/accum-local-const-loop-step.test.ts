import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import { collectUsedOpcodes, executeFunction } from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * 常量上界本地循环步：三块固定形状 `accum-local` + `inc-local` +
 * `cmp-local-const` 合并为 `accum-local-const-loop-step`，以及平坦帧无保护
 * 累加变体 `PLAIN_ADD_LOCAL_TO_ACC_AND_STORE`。
 */

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("常量上界本地循环步与平坦帧累加变体", () => {
  it("常量上界循环合并为 accum-local-const-loop-step", () => {
    const source = `function f(a, b) { let s = 0; for (let i = 0; i < 100; i++) { s += (a ?? b); } return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("accum-local-const-loop-step");
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.ACCUM_LOCAL_CONST_LOOP_STEP_SHORT)).toBe(true);
    expect(used.has(OP.PLAIN_INCREMENT_LOCAL)).toBe(false);
    expectVMMatchesNative(source, "f", [null, 42]);
  });

  it("序列化往返与宽操作数下语义不变", () => {
    const decls = Array.from(
      { length: 260 },
      (_, k) => `let v${k} = ${k};`,
    ).join("");
    const use = Array.from({ length: 260 }, (_, k) => `s += v${k};`).join("");
    const source = `function f(a) { ${decls} let s = 0; let i = 0; ${use} s = 0; for (; i < 12; i++) s += a; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("accum-local-const-loop-step");
    expect(module.operandWidth).toBe(2);
    const decoded = decode(serialize(module));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args: [7] })).toBe(84);
    expectVMMatchesNative(source, "f", [7]);
  });

  it("平坦帧累加使用无保护变体", () => {
    const source = `function f(a, b) { a += b; return a; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions[0]!.flags & 1024).toBe(1024);
    expect(
      collectUsedOpcodes(module).has(OP.PLAIN_ADD_LOCAL_TO_ACC_AND_STORE),
    ).toBe(true);
    expectVMMatchesNative(source, "f", [10, 1]);
  });

  it("语义与原生一致（valueOf 改写索引 / 累加值、const 写保护、BigInt、大上界）", () => {
    const cases: [string, unknown[]][] = [
      [
        `function f() {
          let i = 0;
          let s = { valueOf() { i = 4; return 2; } };
          for (; i < 10; i++) s += i;
          return [String(s), i];
        }`,
        [],
      ],
      [
        `function f() {
          const c = 1;
          let calls = 0;
          let i = 0;
          let s = { valueOf() { calls++; return 1; } };
          try { for (; i < 3; i++) c += s; }
          catch (e) { return [e.constructor.name, calls]; }
        }`,
        [],
      ],
      [
        `function f() {
          const i = 0;
          let s = { valueOf() { return 1; } };
          try { for (; i < 3; i++) s += i; }
          catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      [
        `function f() {
          let s = 0n;
          for (let i = 0n; i < 5n; i++) s += i;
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
