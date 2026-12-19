import { describe, expect, it } from "vitest";

import { OP, compile, decode, serialize } from "@byteveil/core";
import {
  BytecodeBuilder,
  collectUsedOpcodes,
  execute,
  permuteConstantPool,
} from "@byteveil/core/advanced";

function sample() {
  const b = new BytecodeBuilder();
  b.beginFunction({ name: "f", paramCount: 1 });
  b.loadLocal(0).pushConst(1).add().return_();
  b.endFunction();
  return b.build();
}

describe("M5：字节码变换", () => {
  it("常量池布局扰动后语义不变", () => {
    const mod = sample();
    const permuted = permuteConstantPool(mod, 5);
    const decoded = decode(serialize(permuted));
    expect(execute(decoded, { args: [41] })).toBe(42);
  });

  it("常量池扰动保持常量多重集不变", () => {
    const mod = sample();
    const permuted = permuteConstantPool(mod, 5);
    const norm = (arr: readonly unknown[]) => arr.map((v) => String(v)).sort();
    expect(norm(permuted.constants)).toEqual(norm(mod.constants));
  });

  it("常量池扰动回填混合布局中的常量索引", () => {
    const { module } = compile(
      `function f(o){ const x = o.prop; return x + o.other; }`,
      { functionName: "f", sourceType: "script" },
    );
    const permuted = permuteConstantPool(module, 7);
    const decoded = decode(serialize(permuted));
    expect(execute(decoded, { args: [{ prop: 2, other: 3 }] })).toBe(5);
  });

  it("collectUsedOpcodes 收集实际 Opcode", () => {
    const used = collectUsedOpcodes(sample());
    expect(used.has(OP.LOAD_LOCAL)).toBe(true);
    expect(used.has(OP.PUSH_CONST)).toBe(true);
    expect(used.has(OP.ADD)).toBe(true);
    expect(used.has(OP.RETURN)).toBe(true);
  });
});
