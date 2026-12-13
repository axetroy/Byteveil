import { describe, expect, it } from "vitest";

import {
  OPCODE_COUNT,
  OPCODE_INFO,
  featureOpcodes,
  opcodeName,
  type Opcode,
} from "@byteveil/core";

/**
 * 逻辑指令集是字节码格式契约：编号、操作数种类、处理器归属都会随已经发布的
 * 产物一起固化在磁盘上。改动这些值属于格式变更（需要重建 test262 基线、并
 * 在 changeset 里说明），快照在此把变更显式暴露出来，避免无意改号让旧产物
 * 静默跑错指令。
 */
describe("逻辑指令集格式契约", () => {
  it("编号 → 名称 / 操作数种类 / 归属保持稳定", () => {
    const table = Object.keys(OPCODE_INFO)
      .map(Number)
      .sort((a, b) => a - b)
      .map((id) => {
        const info = OPCODE_INFO[id as Opcode];
        return `${id} ${info.name} ${info.operand} ${info.owner ?? "core"}`;
      })
      .join("\n");
    expect(table).toMatchSnapshot();
  });

  it("编号与名称一一对应且无重复", () => {
    const names = Object.values(OPCODE_INFO).map((info) => info.name);
    expect(new Set(names).size).toBe(names.length);
    // OPCODE_COUNT 是编号空间大小（最大编号 + 1），指令集允许留空洞。
    expect(names.length).toBeLessThanOrEqual(OPCODE_COUNT);
    expect(Math.max(...Object.keys(OPCODE_INFO).map(Number))).toBe(
      OPCODE_COUNT - 1,
    );
    for (const [id, info] of Object.entries(OPCODE_INFO)) {
      expect(opcodeName(Number(id))).toBe(info.name);
    }
  });

  it("可选特性的 opcode 列表由归属标注派生", () => {
    const classes = featureOpcodes("classes");
    const owned = Object.keys(OPCODE_INFO)
      .map(Number)
      .filter((id) => OPCODE_INFO[id as Opcode].owner === "classes");
    expect(classes).toEqual(owned);
    // 派生列表必须非空，避免标注整体丢失后特性变成永远关闭。
    expect(classes.length).toBeGreaterThan(0);
    expect(featureOpcodes("iterators").length).toBeGreaterThan(0);
    expect(featureOpcodes("methods").length).toBeGreaterThan(0);
  });
});
