import { describe, expect, it } from "vitest";

import { OP, instructionSize, isOpcode, opcodeName } from "@byteveil/core";

describe("逻辑指令集", () => {
  it("保持稳定的逻辑编号", () => {
    expect(OP.PUSH_CONST).toBe(1);
    expect(OP.RETURN).toBe(77);
    expect(OP.HALT).toBe(79);
  });

  it("能识别合法 / 非法 Opcode", () => {
    expect(isOpcode(OP.ADD)).toBe(true);
    expect(isOpcode(999)).toBe(false);
    // 已移除的 opcode 不应被识别
    expect(isOpcode(0)).toBe(false);
    expect(isOpcode(263)).toBe(false);
  });

  it("指令编码长度正确", () => {
    expect(instructionSize(OP.PUSH_CONST, 4, 2)).toBe(4);
    expect(instructionSize(999, 4, 2)).toBe(-1);
  });

  it("未知编号回退为可诊断名称", () => {
    expect(opcodeName(999)).toBe("UNKNOWN_999");
    expect(opcodeName(OP.ADD)).toBe("ADD");
  });
});
