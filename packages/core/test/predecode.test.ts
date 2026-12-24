import { describe, expect, it } from "vitest";

import {
  compile,
  decode,
  FORMAT_VERSION,
  NO_NAME,
  serialize,
  validateModule,
} from "@byteveil/core";
import { executeFunction } from "@byteveil/core/advanced";
import { OP } from "../src/bytecode/isa.js";
import type { BytecodeModule } from "../src/bytecode/container.js";
import { predecodeModule } from "../src/runtime/predecode.js";

/** 把 u16 小端写入指定位置。 */
function writeU16(bytes: Uint8Array, pos: number, value: number): void {
  bytes[pos] = value & 0xff;
  bytes[pos + 1] = (value >>> 8) & 0xff;
}

describe("加载期预解码", () => {
  it("宽度 1 模块展开为宽度 2，并保持异常表与执行结果", () => {
    const src = [
      "function f(n) {",
      "  let s = 0;",
      "  for (let i = 0; i < n; i++) {",
      "    try {",
      "      if (i === 2) throw new Error('x');",
      "      s += i + 1;",
      "    } catch (e) { s += 10; } finally { s += 1; }",
      "  }",
      "  return s;",
      "}",
    ].join("\n");
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    const decoded = decode(serialize(module));
    expect(decoded.operandWidth).toBe(1);
    const originalCode = Array.from(decoded.code);

    const predecoded = predecodeModule(decoded);
    expect(predecoded.operandWidth).toBe(2);
    expect(Array.from(decoded.code)).toEqual(originalCode);
    expect(predecoded.code.length).toBeGreaterThan(decoded.code.length);
    expect(predecoded.exceptions.length).toBeGreaterThan(0);
    expect(predecoded.exceptions.length).toBe(decoded.exceptions.length);
    for (const entry of predecoded.exceptions) {
      expect(entry.start).toBeLessThan(entry.end);
      expect(entry.end).toBeLessThanOrEqual(predecoded.code.length);
      expect(entry.handler).toBeLessThan(predecoded.code.length);
    }
    expect(() => validateModule(predecoded)).not.toThrow();

    const nativeFn = new Function(`${src}; return f;`)() as (
      n: number,
    ) => number;
    expect(executeFunction(predecoded, 0, { args: [5] })).toBe(nativeFn(5));
  });

  it("重映射嵌套生成器的 bodyOffset", () => {
    const src = [
      "function f(n) {",
      "  function* g(k) { for (let i = 0; i < k; i++) yield i * 2; }",
      "  return [...g(n)].join('-');",
      "}",
    ].join("\n");
    const { module } = compile(src, {
      functionName: "f",
      sourceType: "script",
    });
    const decoded = decode(serialize(module));
    expect(decoded.operandWidth).toBe(1);
    const generatorIndex = decoded.functions.findIndex(
      (fn) => fn.bodyOffset > 0,
    );
    expect(generatorIndex).toBeGreaterThanOrEqual(0);

    const predecoded = predecodeModule(decoded);
    expect(predecoded.operandWidth).toBe(2);
    expect(predecoded.functions[generatorIndex]!.bodyOffset).toBeGreaterThan(0);
    expect(() => validateModule(predecoded)).not.toThrow();

    const nativeFn = new Function(`${src}; return f;`)() as (
      n: number,
    ) => string;
    expect(executeFunction(predecoded, 0, { args: [4] })).toBe(nativeFn(4));
  });

  it("短跳转展开后仍保留相对偏移，并在范围内正确重映射", () => {
    // 构造：JUMP_SHORT 跳过 10 条 LOAD_LOCAL 到 RETURN。
    const loads = 10;
    const code = new Uint8Array(3 + loads * 3 + 2);
    writeU16(code, 0, OP.JUMP_SHORT);
    code[2] = (loads * 3) & 0xff;
    for (let i = 0; i < loads; i++) {
      const pos = 3 + i * 3;
      writeU16(code, pos, OP.LOAD_LOCAL);
      code[pos + 2] = 0;
    }
    writeU16(code, 3 + loads * 3, OP.RETURN);
    const module: BytecodeModule = {
      version: FORMAT_VERSION,
      featureFlags: 0,
      targetWidth: 2,
      operandWidth: 1,
      seed: 0,
      constants: [],
      functions: [
        {
          nameIndex: NO_NAME,
          paramCount: 0,
          length: 0,
          localCount: 1,
          codeOffset: 0,
          codeLength: code.length,
          flags: 0,
          bodyOffset: 0,
        },
      ],
      exceptions: [],
      code,
    };

    const predecoded = predecodeModule(module);
    expect(predecoded.operandWidth).toBe(2);
    expect(predecoded.code.length).toBe(4 + loads * 4 + 2);
    // 短跳转升格为绝对跳转，目标为新的字节偏移 loads * 4 + 4。
    expect(predecoded.code[0]).toBe(OP.JUMP & 0xff);
    expect(predecoded.code[1]).toBe((OP.JUMP >>> 8) & 0xff);
    expect(predecoded.code[2]).toBe((loads * 4 + 4) & 0xff);
    expect(predecoded.code[3]).toBe(((loads * 4 + 4) >>> 8) & 0xff);
    expect(predecoded.words).toBeInstanceOf(Uint16Array);
  });

  it("短跳转展开后超出 i8 范围仍升格为绝对跳转", () => {
    // 40 条 LOAD_LOCAL：旧跨度 120 字节（i8 可表示），新跨度 160 字节（越界）。
    const loads = 40;
    const code = new Uint8Array(3 + loads * 3 + 2);
    writeU16(code, 0, OP.JUMP_SHORT);
    code[2] = (loads * 3) & 0xff;
    for (let i = 0; i < loads; i++) {
      const pos = 3 + i * 3;
      writeU16(code, pos, OP.LOAD_LOCAL);
      code[pos + 2] = 0;
    }
    writeU16(code, 3 + loads * 3, OP.RETURN);
    const module: BytecodeModule = {
      version: FORMAT_VERSION,
      featureFlags: 0,
      targetWidth: 2,
      operandWidth: 1,
      seed: 0,
      constants: [],
      functions: [
        {
          nameIndex: NO_NAME,
          paramCount: 0,
          length: 0,
          localCount: 1,
          codeOffset: 0,
          codeLength: code.length,
          flags: 0,
          bodyOffset: 0,
        },
      ],
      exceptions: [],
      code,
    };

    const predecoded = predecodeModule(module);
    expect(predecoded.operandWidth).toBe(2);
    expect(predecoded.code.length).toBe(4 + loads * 4 + 2);
    expect(predecoded.code[0]).toBe(OP.JUMP & 0xff);
    expect(predecoded.words).toBeInstanceOf(Uint16Array);
    expect(executeFunction(predecoded, 0, { args: [] })).toBeUndefined();
  });

  it("重映射 targetWidth=4 的绝对跳转目标", () => {
    const loads = 2;
    const code = new Uint8Array(6 + loads * 3 + 2);
    writeU16(code, 0, OP.JUMP);
    const oldTarget = 6 + loads * 3;
    code[2] = oldTarget & 0xff;
    code[3] = (oldTarget >>> 8) & 0xff;
    code[4] = 0;
    code[5] = 0;
    for (let i = 0; i < loads; i++) {
      const pos = 6 + i * 3;
      writeU16(code, pos, OP.LOAD_LOCAL);
      code[pos + 2] = 0;
    }
    writeU16(code, oldTarget, OP.RETURN);
    const module: BytecodeModule = {
      version: FORMAT_VERSION,
      featureFlags: 0,
      targetWidth: 4,
      operandWidth: 1,
      seed: 0,
      constants: [],
      functions: [
        {
          nameIndex: NO_NAME,
          paramCount: 0,
          length: 0,
          localCount: 1,
          codeOffset: 0,
          codeLength: code.length,
          flags: 0,
          bodyOffset: 0,
        },
      ],
      exceptions: [],
      code,
    };

    const predecoded = predecodeModule(module);
    expect(predecoded.operandWidth).toBe(2);
    // JUMP 占 6 字节，两条 LOAD_LOCAL 各展开为 4 字节，目标重算为 14。
    expect(Array.from(predecoded.code.slice(2, 6))).toEqual([14, 0, 0, 0]);
    expect(predecoded.code[14]).toBe(OP.RETURN & 0xff);
    expect(predecoded.code[15]).toBe((OP.RETURN >>> 8) & 0xff);
  });

  it("无闭包逃逸的白名单函数标记为扁平槽位并可正确执行", () => {
    const { module } = compile(
      `function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }`,
      { functionName: "f", sourceType: "script" },
    );
    const predecoded = predecodeModule(module);
    expect(predecoded.flatFunctions?.[0]).toBe(true);
    expect(executeFunction(predecoded, 0, { args: [10] })).toBe(45);
    const tdz = compile(
      `function g() { const f = () => x; return f(); let x = 1; }`,
      { functionName: "g", sourceType: "script" },
    ).module;
    expect(predecodeModule(tdz).flatFunctions?.[0]).toBe(false);
  });

  it("宽度 2 模块也会生成对齐指令字视图，且重复预解码幂等", () => {
    const parts = Array.from({ length: 300 }, (_, i) => `"k${i}"`).join(",");
    const { module } = compile(`function f(){ return [${parts}].length; }`, {
      functionName: "f",
    });
    expect(module.operandWidth).toBe(2);
    const predecoded = predecodeModule(module);
    expect(predecoded.words).toBeInstanceOf(Uint16Array);
    expect(predecodeModule(predecoded)).toBe(predecoded);
    expect(executeFunction(predecoded, 0, { args: [] })).toBe(300);
  });
});
