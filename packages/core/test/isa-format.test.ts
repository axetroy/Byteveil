import { describe, expect, it } from "vitest";

import {
  OP,
  OPCODE_COUNT,
  instructionSize,
  isOpcode,
  layoutLabel,
  opcodeLayout,
  opcodeName,
} from "@byteveil/core";

/**
 * 逻辑指令集是字节码格式契约：编号、操作数形状、处理器归属都会随已经发布的
 * 产物一起固化在磁盘上。改动这些值属于格式变更（需要重建 test262 基线、并
 * 在 changeset 里说明），快照在此把变更显式暴露出来，避免无意改号让旧产物
 * 静默跑错指令。
 *
 * 名字来自 `OP` 的键、形状来自 `opcodes.ts` 的布局表、归属来自 `isa.ts` 的
 * 特性归属表——三者在运行时包里都不复存在（那边只有布局数字），所以这份快照
 * 是「人类可读的那一面」的唯一定影。
 */
describe("逻辑指令集格式契约", () => {
  it("编号 → 名称 / 操作数形状 / 归属保持稳定", () => {
    const table: string[] = [];
    for (let id = 0; id < OPCODE_COUNT; id++) {
      const name = isOpcode(id) ? opcodeName(id) : "-";
      table.push(`${id} ${name} ${layoutLabel(opcodeLayout(id))}`);
    }
    expect(table.join("\n")).toMatchSnapshot();
  });

  it("编号与名称一一对应且无重复", () => {
    const ids = Object.values(OP);
    expect(new Set(ids).size).toBe(ids.length);
    // 编号按 isa.ts 的语义分组连续分配，OPCODE_COUNT 即指令条数，无空闲槽。
    expect(ids.length).toBeLessThanOrEqual(OPCODE_COUNT);
    expect(Math.max(...ids)).toBe(OPCODE_COUNT - 1);
    for (const [name, id] of Object.entries(OP)) {
      expect(opcodeName(id)).toBe(name);
      expect(isOpcode(id)).toBe(true);
    }
    // 空闲编号既没有名字也不算已知指令。
    expect(isOpcode(OPCODE_COUNT)).toBe(false);
    expect(isOpcode(-1)).toBe(false);
    expect(opcodeName(999)).toBe("UNKNOWN_999");
  });

  it("编码长度与操作数形状一致", () => {
    // 每条已知指令的长度都必须由形状推得（未知编号没有长度）。
    for (const id of Object.values(OP)) {
      expect(instructionSize(id, 4, 2, 2)).toBeGreaterThan(0);
    }
    // 默认 opcodeWidth=2 时，每条指令多 1 字节 opcode。
    expect(instructionSize(OP.NOP, 4, 2, 2)).toBe(2);
    expect(instructionSize(OP.NOP, 4, 2, 1)).toBe(1);
    expect(instructionSize(OP.PUSH_CONST, 4, 2, 2)).toBe(4);
    expect(instructionSize(OP.PUSH_CONST, 4, 2, 1)).toBe(3);
    expect(instructionSize(OP.LOAD_LOCAL, 4, 2, 2)).toBe(4);
    expect(instructionSize(OP.LOAD_LOCAL, 4, 2, 1)).toBe(3);
    expect(instructionSize(OP.MAKE_ARRAY, 4, 2, 2)).toBe(4);
    expect(instructionSize(OP.MAKE_ARRAY, 4, 2, 1)).toBe(3);
    expect(instructionSize(OP.DUP, 4, 2, 2)).toBe(2);
    expect(instructionSize(OP.DUP, 4, 2, 1)).toBe(1);
    expect(instructionSize(OP.JUMP, 4, 2, 2)).toBe(6);
    expect(instructionSize(OP.JUMP, 4, 2, 1)).toBe(5);
    expect(instructionSize(OP.JUMP_SHORT, 4, 2, 2)).toBe(3);
    expect(instructionSize(OP.JUMP_SHORT, 4, 2, 1)).toBe(2);
    expect(instructionSize(OP.CMP_LESS_THAN_LOCALS, 4, 2, 2)).toBe(10);
    expect(instructionSize(OP.CMP_LESS_THAN_LOCALS, 4, 2, 1)).toBe(9);
    expect(instructionSize(OP.CMP_LESS_THAN_LOCALS_SHORT, 4, 2, 2)).toBe(7);
    expect(instructionSize(OP.CMP_LESS_THAN_LOCALS_SHORT, 4, 2, 1)).toBe(6);
    // 操作数宽度收窄到 1 字节后按形状整体变小。
    expect(instructionSize(OP.LOAD_LOCAL, 4, 1, 2)).toBe(3);
    expect(instructionSize(OP.LOAD_LOCAL, 4, 1, 1)).toBe(2);
    expect(instructionSize(OP.CMP_LESS_THAN_LOCALS, 2, 1, 2)).toBe(6);
    expect(instructionSize(OP.CMP_LESS_THAN_LOCALS, 2, 1, 1)).toBe(5);
    expect(instructionSize(999, 4, 2, 2)).toBe(-1);
  });
});
