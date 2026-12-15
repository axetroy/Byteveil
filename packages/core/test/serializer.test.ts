import { describe, expect, it } from "vitest";

import {
  BytecodeFormatError,
  OPCODE_COUNT,
  decode,
  serialize,
  validateModule,
} from "@byteveil/core";
import { BytecodeBuilder, execute } from "@byteveil/core/advanced";

// 构造一个示例模块：add(a, b) { const s = a + b; return s; }
function sample() {
  const b = new BytecodeBuilder();
  b.beginFunction({ name: "add", paramCount: 2, localCount: 3 });
  b.loadLocal(0).loadLocal(1).add().storeLocal(2).loadLocal(2).return_();
  b.endFunction();
  return b.build();
}

describe("序列化 / 反序列化", () => {
  it("往返可逆，且执行结果一致", () => {
    const mod = sample();
    const decoded = decode(serialize(mod));

    expect(decoded.constants).toEqual([...mod.constants]);
    expect(decoded.functions).toEqual([...mod.functions]);
    expect(Array.from(decoded.code)).toEqual(Array.from(mod.code));
    expect(execute(decoded, { args: [2, 3] })).toBe(5);
    validateModule(decoded);
  });

  it("拒绝错误的魔数", () => {
    const bytes = serialize(sample());
    bytes[0] = 0;
    expect(() => decode(bytes)).toThrow(BytecodeFormatError);
  });

  it("拒绝不支持的版本", () => {
    const bytes = serialize(sample());
    bytes[4] = 99; // 版本字段紧跟 4 字节魔数
    expect(() => decode(bytes)).toThrow(/version/);
  });

  it("拒绝截断的代码段（结构可解码但校验失败）", () => {
    const bytes = serialize(sample());
    const decoded = decode(bytes.subarray(0, bytes.length - 3));
    expect(() => validateModule(decoded)).toThrow(BytecodeFormatError);
  });

  it("拒绝非法 Opcode", () => {
    const mod = sample();
    const code = Uint8Array.from(mod.code);
    code[0] = OPCODE_COUNT; // 编号空间外的操作码（始终非法）
    const bad = { ...mod, code };
    expect(() => validateModule(bad)).toThrow(/opcode/);
  });
});
