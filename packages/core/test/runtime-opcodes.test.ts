import { describe, expect, it } from "vitest";

import { compile, createRuntime, obfuscate, serialize } from "@byteveil/core";
import { collectUsedOpcodes } from "@byteveil/core/advanced";

const FIB = `function fib(n) { if (n <= 1) return n; return fib(n - 1) + fib(n - 2); }`;

/**
 * 产物 Opcode 并集与精简运行时的创建期校验。
 *
 * 默认运行时行为不变；这里只锁定新增的可选数据/校验契约。
 */
describe("Opcode 并集与精简运行时边界", () => {
  it("obfuscate 暴露的并集与实际字节码一致", () => {
    const result = obfuscate(FIB);
    const module = compile(FIB).module;
    expect(result.usedOpcodes).toEqual(collectUsedOpcodes(module));
    expect(result.usedOpcodes.size).toBeGreaterThan(0);
  });

  it("白名单完整时运行时按原行为执行", () => {
    const result = obfuscate(FIB);
    const bytes = serialize(compile(FIB).module);
    const rt = createRuntime(bytes, { supportedOpcodes: result.usedOpcodes });
    expect(rt.call(0, [12], undefined)).toBe(144);
  });

  it("白名单缺 Opcode 时在创建期报错，而不是执行到一半", () => {
    const used = obfuscate(FIB).usedOpcodes;
    const bytes = serialize(compile(FIB).module);
    const missing = new Set([...used].slice(0, -1));
    expect(() => createRuntime(bytes, { supportedOpcodes: missing })).toThrow(
      /does not support/,
    );
  });

  it("不传白名单时保持完整运行时行为", () => {
    const bytes = serialize(compile(FIB).module);
    expect(createRuntime(bytes).call(0, [12], undefined)).toBe(144);
  });

  it("只读自引用函数名走轻量桥接，保持 delete 的原生语义", () => {
    const code = obfuscate(FIB).code;
    expect(code).not.toContain("__bv_bridge");
    expect(code).toContain('Object.defineProperty(__bv_globals, "fib"');
    expect(code).toContain("configurable: false");
  });
});
