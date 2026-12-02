import { describe, expect, it } from "vitest";

import {
  BytecodeBuilder,
  OPCODE_COUNT,
  createOpcodeMap,
  decode,
  execute,
  obfuscate,
  serialize,
} from "@byteveil/core";

function sample() {
  const b = new BytecodeBuilder();
  b.beginFunction({ name: "add", paramCount: 2 });
  b.loadLocal(0).loadLocal(1).add().return_();
  b.endFunction();
  return b.build();
}

describe("M5：Opcode 随机化", () => {
  it("相同种子产生相同映射（可复现）", () => {
    const a = createOpcodeMap(123);
    const b = createOpcodeMap(123);
    expect(a.logicalToPhysical).toEqual(b.logicalToPhysical);
    expect(a.physicalToLogical).toEqual(b.physicalToLogical);
  });

  it("物理映射为互不相同的双射", () => {
    const map = createOpcodeMap(1);
    expect(map.logicalToPhysical).toHaveLength(OPCODE_COUNT);
    expect(new Set(map.logicalToPhysical).size).toBe(OPCODE_COUNT);
    for (let logical = 0; logical < OPCODE_COUNT; logical++) {
      const physical = map.logicalToPhysical[logical]!;
      expect(map.physicalToLogical[physical]).toBe(logical);
    }
  });

  it("不同种子产生不同映射", () => {
    const a = createOpcodeMap(1).logicalToPhysical;
    const b = createOpcodeMap(2).logicalToPhysical;
    expect(a).not.toEqual(b);
  });

  it("带映射的序列化 / 反序列化往返可逆", () => {
    const mod = sample();
    const map = createOpcodeMap(7);
    const decoded = decode(serialize(mod, map), map);
    expect(Array.from(decoded.code)).toEqual(Array.from(mod.code));
    expect(execute(decoded, { args: [2, 3] })).toBe(5);
  });

  it("obfuscate 相同种子输出一致、不同种子输出不同", () => {
    const src = `/* @virtualize */ function add(a, b) { return a + b; }`;
    const a = obfuscate(src, { seed: 42 }).code;
    const b = obfuscate(src, { seed: 42 }).code;
    expect(a).toBe(b);
    const c = obfuscate(src, { seed: 7 }).code;
    expect(c).not.toBe(a);
  });
});
