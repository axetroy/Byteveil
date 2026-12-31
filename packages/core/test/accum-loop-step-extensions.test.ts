import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import { collectUsedOpcodes, executeFunction } from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative } from "./helpers.js";

/**
 * 常量累加 / 本地算术循环步超级指令。
 *
 * 覆盖 `accum-const-local`（算术）、`accum-local`（`- * / %`）与
 * `accum-local-mul-const` 与回边 `inc-cmp-local` 的融合；验证 IR 形状、
 * 字节码选择、平坦帧、宽操作数与序列化往返，以及检查顺序与原生一致。
 */

function irOps(source: string, name = "f"): string[] {
  const { ir } = compile(source, { functionName: name, sourceType: "script" });
  return ir.blocks.flatMap((block) =>
    block.instructions.map((instruction) => instruction.op),
  );
}

describe("常量 / 本地算术循环步超级指令", () => {
  it("常量累加循环融合成 accum-const-loop-step 并使用对应 opcode", () => {
    const cases: Array<[string, string, number]> = [
      [
        `function f(n) { let s = ""; for (let i = 0; i < n; i++) s += "x"; return s; }`,
        "accum-const-loop-step",
        OP.ACCUM_ADD_CONST_LOOP_STEP_SHORT,
      ],
      [
        `function f(n) { let s = 1; for (let i = 0; i < n; i++) s *= 2; return s; }`,
        "accum-const-loop-step",
        OP.ACCUM_MUL_CONST_LOOP_STEP_SHORT,
      ],
      [
        `function f(n) { let s = 1000; for (let i = 0; i < n; i++) s -= 3; return s; }`,
        "accum-const-loop-step",
        OP.ACCUM_SUB_CONST_LOOP_STEP_SHORT,
      ],
      [
        `function f(n) { let s = 1000; for (let i = 1; i < n; i++) s /= 2; return s; }`,
        "accum-const-loop-step",
        OP.ACCUM_DIV_CONST_LOOP_STEP_SHORT,
      ],
      [
        `function f(n) { let s = 1000; for (let i = 1; i < n; i++) s %= 7; return s; }`,
        "accum-const-loop-step",
        OP.ACCUM_MOD_CONST_LOOP_STEP_SHORT,
      ],
    ];
    for (const [source, irOp, opcode] of cases) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(irOps(source)).toContain(irOp);
      expect(irOps(source)).not.toContain("inc-cmp-local");
      expect(collectUsedOpcodes(module).has(opcode)).toBe(true);
      expectVMMatchesNative(source, "f", [8]);
    }
  });

  it("本地算术循环融合成 accum-local-arith-loop-step", () => {
    const cases: Array<[string, number, unknown[]]> = [
      [
        `function f(n) { let s = 0; for (let i = 0; i < n; i++) s -= i; return s; }`,
        OP.ACCUM_SUB_LOCAL_LOOP_STEP_SHORT,
        [10],
      ],
      [
        `function f(n) { let s = 1; for (let i = 1; i < n; i++) s *= i; return s; }`,
        OP.ACCUM_MULTIPLY_LOCAL_LOOP_STEP_SHORT,
        [6],
      ],
      [
        `function f(n) { let s = 1000; for (let i = 1; i < n; i++) s /= i; return s; }`,
        OP.ACCUM_DIV_LOCAL_LOOP_STEP_SHORT,
        [6],
      ],
      [
        `function f(n) { let s = 1000; for (let i = 1; i < n; i++) s %= i; return s; }`,
        OP.ACCUM_MOD_LOCAL_LOOP_STEP_SHORT,
        [6],
      ],
    ];
    for (const [source, opcode, args] of cases) {
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      expect(irOps(source)).toContain("accum-local-arith-loop-step");
      expect(collectUsedOpcodes(module).has(opcode)).toBe(true);
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("s += i * 2 融合成 accum-local-mul-const-loop-step", () => {
    const source = `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i * 2; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("accum-local-mul-const-loop-step");
    expect(
      collectUsedOpcodes(module).has(OP.ACCUM_LOCAL_MUL_CONST_LOOP_STEP_SHORT),
    ).toBe(true);
    expectVMMatchesNative(source, "f", [10]);
  });

  it("循环不变量本地累加也能融合（不再要求操作数与索引相同）", () => {
    const source = `function f(n, k) { let s = 0; for (let i = 0; i < n; i++) s += k; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("accum-local-loop-step");
    expect(collectUsedOpcodes(module).has(OP.ACCUM_LOCAL_LOOP_STEP_SHORT)).toBe(
      true,
    );
    expectVMMatchesNative(source, "f", [7, 3]);
  });

  it("平坦帧下使用新循环步指令并保持语义", () => {
    const source = `function f(n, s) { for (var i = 0; i < n; i++) s += "x"; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.functions[0]!.flags & 1024).toBe(1024);
    expect(
      collectUsedOpcodes(module).has(OP.ACCUM_ADD_CONST_LOOP_STEP_SHORT),
    ).toBe(true);
    expectVMMatchesNative(source, "f", [5, ""]);
  });

  it("宽操作数、序列化往返与预解码后语义不变", () => {
    const decls = Array.from(
      { length: 260 },
      (_, k) => `let v${k} = ${k};`,
    ).join("");
    const use = Array.from({ length: 260 }, (_, k) => `s += v${k};`).join("");
    const source = `function f(n) { ${decls} let s = ""; let i = 0; ${use} s = ""; for (; i < n; i++) s += "x"; return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(irOps(source)).toContain("accum-const-loop-step");
    expect(module.operandWidth).toBe(2);
    const decoded = decode(serialize(module));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    validateModule(predecoded);
    expect(executeFunction(predecoded, 0, { args: [7] })).toBe("xxxxxxx");
    expectVMMatchesNative(source, "f", [7]);
  });

  it("检查顺序与原生一致（valueOf 改写索引 / 累加值、const、TDZ、BigInt）", () => {
    const cases: [string, unknown[]][] = [
      // valueOf 在累加阶段改写索引：后续自增 / 比较必须读到改写后的值。
      [
        `function f() {
          let i = 0;
          let s = { valueOf() { i = 4; return 2; } };
          for (; i < 10; i++) s += 1;
          return [String(s), i];
        }`,
        [],
      ],
      [
        `function f() {
          let i = 0;
          let s = { valueOf() { i = 2; return 3; } };
          for (; i < 8; i++) s -= 1;
          return [String(s), i];
        }`,
        [],
      ],
      [
        `function f() {
          let i = 0;
          let s = { valueOf() { i = 3; return 2; } };
          for (; i < 8; i++) s *= 2;
          return [String(s), i];
        }`,
        [],
      ],
      // const 写保护：TypeError 在 valueOf 之后抛出，且不写回。
      [
        `function f() {
          let calls = 0;
          const c = { valueOf() { calls++; return 1; } };
          try { for (let i = 0; i < 3; i++) c += 1; }
          catch (e) { return [e.constructor.name, calls]; }
        }`,
        [],
      ],
      // 索引槽为 const：自增阶段抛 TypeError。
      [
        `function f() {
          const i = 0;
          let s = 0;
          try { for (; i < 3; i++) s += 1; }
          catch (e) { return e.constructor.name; }
        }`,
        [],
      ],
      // TDZ：读槽先检查。
      [
        `function f() {
          let s = 0;
          try { for (let i = 0; i < 2; i++) s += t; }
          catch (e) { return e.constructor.name; }
          let t = 1;
        }`,
        [],
      ],
      // BigInt 累加与乘法。
      [
        `function f() {
          let s = 0n;
          for (let i = 0n; i < 5n; i++) s += 2n;
          return String(s);
        }`,
        [],
      ],
      [
        `function f() {
          let s = 1n;
          for (let i = 0n; i < 5n; i++) s *= 2n;
          return String(s);
        }`,
        [],
      ],
      // 字符串与数字的混合累加。
      [
        `function f(n) {
          let s = "";
          for (let i = 0; i < n; i++) s += 1;
          return s;
        }`,
        [5],
      ],
      // 目标与索引重叠：累加后再自增。
      [
        `function f(n) {
          let i = 0;
          for (; i < n; i++) i += 0;
          return i;
        }`,
        [5],
      ],
      [
        `function f(n, j) {
          let i = 0;
          for (; i < n; i++) i -= j;
          return i;
        }`,
        [5, 0],
      ],
    ];
    for (const [source, args] of cases) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
