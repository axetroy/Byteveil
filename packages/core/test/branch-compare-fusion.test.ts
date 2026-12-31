/**
 * 分支与比较 AOT 融合的差分回归测试。
 *
 * 覆盖：
 * - `load-local x; branch` → `JUMP_IF_FALSE_LOCAL`（`if (x)` / `while (x)`）
 * - `load-local x; unary !; branch` → `JUMP_IF_TRUE_LOCAL`（`if (!x)`）
 * - `push-const k; binary 比较; branch` → `CMP_*_TOP_CONST`（`i % 2 === 0`）
 * - `load-local2 a b; binary 比较` → `*_LOCALS`（值位置 `a === b`）
 *
 * 同时验证真值判断、TDZ、比较强制转换与 valueOf 顺序、异常传播、平坦帧 /
 * Cell 帧、长跳转、宽操作数与序列化预解码往返。
 */
import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize, validateModule } from "@byteveil/core";
import { collectUsedOpcodes, executeFunction } from "@byteveil/core/advanced";
import { predecodeModule } from "../src/runtime/predecode.js";

import { expectVMMatchesNative, expectVMThrows } from "./helpers.js";

describe("分支与比较融合", () => {
  it("if (x) / while (x) 融合为 JUMP_IF_FALSE_LOCAL 并覆盖真值语义", () => {
    const source = `function f(x) {
      let n = 0;
      if (x) n += 1;
      let guard = 3;
      while (x && guard-- > 0) { n += 2; x = n > 2 ? 0 : x; }
      return n + (x ? 10 : 20);
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = collectUsedOpcodes(module);
    expect(ops.has(OP.JUMP_IF_FALSE_LOCAL_SHORT)).toBe(true);
    expect(ops.has(OP.JUMP_IF_TRUE_LOCAL_SHORT)).toBe(false);
    const falsy: unknown[] = [false, 0, -0, 0n, "", null, undefined, NaN];
    for (const value of falsy) expectVMMatchesNative(source, "f", [value]);
    for (const value of [true, 1, -1, 1n, "x", {}, []]) {
      expectVMMatchesNative(source, "f", [value]);
    }
  });

  it("if (!x) 融合为 JUMP_IF_TRUE_LOCAL", () => {
    const source = `function f(x) {
      let n = 0;
      if (!x) n += 1;
      if (!!x) n += 4;
      return n;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(collectUsedOpcodes(module).has(OP.JUMP_IF_TRUE_LOCAL_SHORT)).toBe(
      true,
    );
    for (const value of [false, 0, "", null, undefined, NaN, true, 1, "x"]) {
      expectVMMatchesNative(source, "f", [value]);
    }
  });

  it("局部槽分支保持 TDZ 检查", () => {
    const source = `function f() {
      if (x) return 1;
      let x = 1;
      return 0;
    }`;
    expectVMThrows(source, "f", "ReferenceError");
    const source2 = `function f() {
      let y = 0;
      while (y < 3) {
        if (z) return 1;
        let z = y;
        y++;
      }
      return 0;
    }`;
    expectVMThrows(source2, "f", "ReferenceError");
  });

  it("栈顶值与常量比较分支覆盖全部比较运算符", () => {
    const cases: [string, string][] = [
      ["<", "a < 3"],
      ["<=", "a <= 3"],
      [">", "a > 3"],
      [">=", "a >= 3"],
      ["===", "a === 3"],
      ["!==", "a !== 3"],
      ["==", "a == 3"],
      ["!=", "a != 3"],
    ];
    for (const [operator, expr] of cases) {
      const source = `function f(a) {
        let s = 0;
        if ((${expr})) s += 1;
        if (a % 2 ${operator} 1) s += 2;
        return s;
      }`;
      const { module } = compile(source, {
        functionName: "f",
        sourceType: "script",
      });
      const ops = collectUsedOpcodes(module);
      expect(ops.size).toBeGreaterThan(0);
      for (const value of [0, 1, 2, 3, 4, -1, "3", null, undefined]) {
        expectVMMatchesNative(source, "f", [value]);
      }
    }
    const { module } = compile(
      `function f(i) { return i % 2 === 0 ? 1 : 0; }`,
      { functionName: "f", sourceType: "script" },
    );
    expect(
      collectUsedOpcodes(module).has(OP.CMP_STRICT_EQUAL_TOP_CONST_SHORT),
    ).toBe(true);
  });

  it("栈顶值比较分支保留强制转换顺序、异常与下层栈值", () => {
    const source = `function f(a, b) {
      const log = [];
      const o = { valueOf() { log.push("v"); return 2; } };
      const r1 = (o > 1) ? "y" : "n";
      const r2 = [a > 0 ? 1 : 2, b === "x" ? 3 : 4];
      let caught = "";
      try {
        if (Symbol("s") < 1) caught = "no";
      } catch (e) {
        caught = e.constructor.name;
      }
      let c = 0;
      try {
        if (({ valueOf() { throw new RangeError("boom"); } }) > 0) c = 1;
      } catch (e) {
        c = e instanceof RangeError ? 2 : 3;
      }
      return [r1, r2, log.join(","), caught, c].join("|");
    }`;
    expectVMMatchesNative(source, "f", [1, "x"]);
    expectVMMatchesNative(source, "f", [-1, "y"]);
    const strict = `function f(a, b) { return [a === b, a !== b, a < b, a >= b]; }`;
    expectVMMatchesNative(strict, "f", [1, "1"]);
    expectVMMatchesNative(strict, "f", [1, 1]);
    expectVMMatchesNative(strict, "f", [null, undefined]);
  });

  it("值位置局部比较融合覆盖全部比较运算符", () => {
    const expressions = [
      "a < b",
      "a <= b",
      "a > b",
      "a >= b",
      "a === b",
      "a !== b",
      "a == b",
      "a != b",
    ];
    const source = `function f(a, b) {
      return [${expressions.join(", ")}];
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = collectUsedOpcodes(module);
    for (const opcode of [
      OP.LESS_THAN_LOCALS,
      OP.LESS_EQUAL_LOCALS,
      OP.GREATER_THAN_LOCALS,
      OP.GREATER_EQUAL_LOCALS,
      OP.STRICT_EQUAL_LOCALS,
      OP.STRICT_NOT_EQUAL_LOCALS,
      OP.LOOSE_EQUAL_LOCALS,
      OP.LOOSE_NOT_EQUAL_LOCALS,
    ]) {
      expect(ops.has(opcode)).toBe(true);
    }
    for (const args of [
      [1, 2],
      [2, 1],
      [1, 1],
      [1, "1"],
      ["a", "b"],
      [null, undefined],
      [0n, 0],
    ]) {
      expectVMMatchesNative(source, "f", args);
    }
  });

  it("值位置局部比较保持 TDZ 检查与求值顺序", () => {
    const source = `function f() {
      return a === b;
      let a = 1;
    }`;
    expectVMThrows(source, "f", "ReferenceError");
    const source2 = `function f(a, b) {
      let x = a;
      return [x === b, a < b];
    }`;
    for (const args of [
      [1, 1],
      [1, 2],
      ["x", "x"],
    ]) {
      expectVMMatchesNative(source2, "f", args);
    }
  });

  it("Cell 帧与平坦帧均正确执行新指令", () => {
    const flatSource = `function f(x, i, a, b) {
      let s = 0;
      if (x) s += 1;
      if (!x) s += 2;
      s += (i % 2 === 0) ? 4 : 8;
      s += (a === b) ? 16 : 32;
      return s;
    }`;
    const cellSource = `function f(x, i, a, b) {
      const k = 1;
      let s = k - 1;
      if (x) s += 1;
      if (!x) s += 2;
      s += (i % 2 === 0) ? 4 : 8;
      s += (a === b) ? 16 : 32;
      return s;
    }`;
    for (const source of [flatSource, cellSource]) {
      for (const args of [
        [true, 2, 1, 1],
        [false, 3, 1, 2],
        [0, 0, "a", "a"],
      ]) {
        expectVMMatchesNative(source, "f", args);
      }
    }
  });

  it("长跳转、宽操作数与序列化预解码往返", () => {
    // 填充足够多语句迫使短跳越界升格为长跳转形态。
    const filler = Array.from({ length: 90 }, (_, i) => `n += ${i};`).join(
      "\n",
    );
    const source = `function f(x, a, b) {
      let n = 0;
      if (x) { ${filler} } else { n += 1000; }
      if (!x) { ${filler} } else { n += 2000; }
      if (a % 2 === 0) { ${filler} } else { n += 3000; }
      n += (a === b) ? 7 : 9;
      return n;
    }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const ops = collectUsedOpcodes(module);
    expect(ops.has(OP.JUMP_IF_FALSE_LOCAL)).toBe(true);
    expect(ops.has(OP.JUMP_IF_TRUE_LOCAL)).toBe(true);
    expect(ops.has(OP.CMP_STRICT_EQUAL_TOP_CONST)).toBe(true);
    for (const args of [
      [true, 2, 2],
      [false, 3, 4],
      [0, 0, 0],
    ]) {
      expectVMMatchesNative(source, "f", args);
    }

    // 260 个局部迫使 operandWidth = 2，并验证序列化 / 预解码往返。
    const declarations = Array.from(
      { length: 260 },
      (_, i) => `let v${i} = ${i};`,
    ).join("\n");
    const wideSource = `function f(x, a, b) {
      ${declarations}
      let n = v259;
      if (x) n += 1;
      if (!x) n += 2;
      if (a % 2 === 0) n += 4;
      n += (a === b) ? 8 : 16;
      return n;
    }`;
    const wideCompiled = compile(wideSource, {
      functionName: "f",
      sourceType: "script",
    });
    expect(wideCompiled.module.operandWidth).toBe(2);
    const decoded = decode(serialize(wideCompiled.module));
    validateModule(decoded);
    const predecoded = predecodeModule(decoded);
    for (const args of [
      [true, 2, 2],
      [false, 3, 4],
    ]) {
      const vm = executeFunction(decoded, 0, { args });
      expect(vm).toEqual(executeFunction(predecoded, 0, { args }));
      expect(vm).toEqual(
        (
          new Function(`${wideSource}\nreturn f;`)() as (
            ...a: unknown[]
          ) => unknown
        )(...args),
      );
    }
  });

  it("分支融合不会影响相邻表达式的栈深度", () => {
    const source = `function f(a, b) {
      return [a + 1, (a > b) ? 2 : 3, b % 2 === 0 ? 4 : 5, a === b];
    }`;
    for (const args of [
      [1, 2],
      [2, 2],
      [0, 0],
    ]) {
      expectVMMatchesNative(source, "f", args);
    }
  });
});
