import { describe, expect, it } from "vitest";

import { compile, createRuntime, decode, serialize } from "@byteveil/core";

describe("P0：操作数位宽（u8 / u16）", () => {
  it("常量池 / 槽位都较小则使用 1 字节操作数", () => {
    const { module } = compile("function f(a,b){ return a + b; }", {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.operandWidth).toBe(1);
    const decoded = decode(serialize(module, { compression: true }));
    expect(decoded.operandWidth).toBe(1);
    expect(createRuntime(serialize(module)).call(0, [2, 3], undefined)).toBe(5);
  });

  it("常量索引超过 u8 时回退 2 字节操作数，语义不变", () => {
    // 生成 300 个不同常量（字符串），迫使常量索引越过 255。
    const parts = Array.from({ length: 300 }, (_, i) => `"k${i}"`).join(",");
    const source = `function f(){ return [${parts}].length; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.operandWidth).toBe(2);
    const decoded = decode(serialize(module));
    expect(decoded.operandWidth).toBe(2);
    expect(createRuntime(serialize(module)).call(0, [], undefined)).toBe(300);
  });

  it("槽位下标超过 255 时预扫描直接选择 2 字节操作数，语义不变", () => {
    // 300 个参数占满槽位 0..299，迫使槽位下标越过 255。
    const params = Array.from({ length: 300 }, (_, i) => `p${i}`);
    const source = `function f(${params.join(",")}) { return p0 + p299; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(module.operandWidth).toBe(2);
    const args = params.map((_, i) => i);
    expect(createRuntime(serialize(module)).call(0, args, undefined)).toBe(299);
  });
});
