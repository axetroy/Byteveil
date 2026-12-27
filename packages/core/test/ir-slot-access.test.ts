import { describe, expect, it } from "vitest";

import { propagateConstants } from "../src/ir/constant-prop.js";
import {
  TEMP_BINDING_BASE,
  type FunctionIR,
  type IRInstruction,
} from "../src/ir/nodes.js";
import { shareLocalSlots } from "../src/ir/slots.js";

/**
 * 中端优化对「本地槽位读写集合」的逐指令分类。
 *
 * 槽位复用与常量传播各自维护一份指令的槽位读/写表：漏掉一条指令就会在
 * 改写或死存储删除时误判活跃性。这里用合成 IR 把每条涉及槽位的指令都走一遍，
 * 既锁住分类覆盖，也验证改写后不再残留原始临时绑定。
 */

const T1 = TEMP_BINDING_BASE + 1;
const T2 = TEMP_BINDING_BASE + 2;
const T3 = TEMP_BINDING_BASE + 3;
const U1 = 1;

/** 覆盖所有涉及本地槽位的 IR 指令（临时槽与用户绑定各取一些）。 */
const SLOT_INSTRUCTIONS: IRInstruction[] = [
  { op: "load-local", binding: T1 },
  { op: "load-local", binding: U1 },
  { op: "load-local-optional", binding: T2 },
  { op: "get-property-local-const", binding: T3, key: "p" },
  { op: "store-local", binding: T1 },
  { op: "store-const-local", binding: T2, value: 1 },
  { op: "get-property-const-local", binding: T3, key: "p" },
  {
    op: "get-property-local-const-store",
    target: T1,
    source: T2,
    key: "p",
  },
  { op: "get-property-local-dynamic", target: T2, key: U1 },
  { op: "get-property-local-dynamic", target: U1, key: T2 },
  { op: "copy-local", source: T1, target: T2 },
  { op: "inc-local", binding: T1, delta: 1 },
  { op: "accum-local", first: T1, second: T2, operator: "+" },
  { op: "accum-const-local", binding: T1, operator: "+", value: 1 },
  {
    op: "accum-local-index-local",
    target: T1,
    base: T2,
    index: T3,
    operator: "+",
  },
  { op: "accum-local-mul", target: T1, first: T2, second: T3 },
  { op: "accum-prop-const-local", target: T1, key: "p", value: 1 },
  { op: "accum-prop-const-local-sub", target: T1, key: "p", value: 1 },
  { op: "accum-prop-const-local-mul", target: T1, key: "p", value: 2 },
  { op: "accum-prop-const-local-div", target: T1, key: "p", value: 2 },
  { op: "accum-prop-const-local-mod", target: T1, key: "p", value: 2 },
  { op: "accum-prop-local-local", target: T1, key: "p", source: T2 },
  { op: "accum-prop-local-local-sub", target: T1, key: "p", source: T2 },
  { op: "accum-prop-local-local-mul", target: T1, key: "p", source: T2 },
  { op: "accum-prop-local-local-div", target: T1, key: "p", source: T2 },
  { op: "accum-prop-local-local-mod", target: T1, key: "p", source: T2 },
  { op: "accum-up-local", depth: 1, binding: U1, source: T1, operator: "+" },
  { op: "accum-up-up", depth: 1, binding: U1, source: U1, operator: "+" },
  { op: "load-local2", first: T1, second: T2 },
  { op: "add-locals", first: T1, second: T2 },
  { op: "sub-locals", first: T1, second: T2 },
  { op: "mul-locals", first: T1, second: T2 },
  { op: "div-locals", first: T1, second: T2 },
  { op: "mod-locals", first: T1, second: T2 },
  {
    op: "cmp-branch",
    operator: "<",
    first: T1,
    second: T2,
    target: 0,
  },
  {
    op: "cmp-local-prop-const",
    operator: "<",
    first: T1,
    second: T2,
    key: "length",
    target: 0,
  },
  { op: "inc-cmp-local", operator: "<", first: T1, second: T2, target: 0 },
  {
    op: "inc-cmp-local-prop-const",
    operator: "<",
    first: T1,
    second: T2,
    key: "length",
    target: 0,
  },
  {
    op: "iterator-next-branch",
    iterator: T1,
    next: T2,
    target: 0,
  },
  { op: "iterator-next-fast-branch", iterator: T1, target: 0 },
  {
    op: "iterator-next-slow-branch",
    iterator: T1,
    next: T2,
    target: 0,
  },
  { op: "declare-global-lex", name: "x", binding: T1 },
  { op: "mark-const", binding: T1 },
  { op: "refresh-binding", binding: T1 },
  { op: "mark-tdz", binding: T1 },
  { op: "init-binding", binding: T1 },
  { op: "init-fn-name", binding: T1 },
];

function makeIR(instructions: IRInstruction[], id = 7): FunctionIR {
  return {
    id,
    params: [],
    length: 0,
    locals: [U1, T1, T2, T3],
    blocks: [{ id: 0, instructions, terminator: { op: "return" } }],
    entry: 0,
    sourceRange: { start: 0, end: 0 },
    async: false,
    strict: true,
    generator: false,
    prologueInstructionCount: 0,
  };
}

describe("IR 槽位读写分类", () => {
  it("槽位复用改写所有指令的临时操作数", () => {
    const original = SLOT_INSTRUCTIONS.map((instruction) => ({
      ...instruction,
    }));
    const result = shareLocalSlots(makeIR(SLOT_INSTRUCTIONS));
    const rewritten = result.blocks[0]!.instructions;

    expect(rewritten).toHaveLength(original.length);
    // 输出槽位绑定落在 id * MAX_TEMP_SLOTS 区间内，且不再引用原始临时绑定。
    const slotStart = TEMP_BINDING_BASE + 7 * 0x10000;
    const isSlot = (id: number) => id >= slotStart && id < slotStart + 0x10000;
    const ids = (instruction: IRInstruction): number[] =>
      Object.values(instruction).filter(
        (value): value is number =>
          typeof value === "number" && value >= TEMP_BINDING_BASE,
      );
    for (const [index, instruction] of rewritten.entries()) {
      if (index === 26) {
        // accum-up-local：binding 属于父帧，不应改写；只有 source 是本帧槽位。
        expect(instruction).toMatchObject({ binding: U1 });
      }
      if (index === 27) {
        // accum-up-up：两操作数都在父帧，原样保留。
        expect(instruction).toEqual(original[index]);
        continue;
      }
      for (const id of ids(instruction)) {
        expect(isSlot(id)).toBe(true);
      }
    }
    expect(result.locals.every((id) => id === U1 || isSlot(id))).toBe(true);
    expect(
      rewritten.every(
        (instruction, index) => instruction.op === original[index]!.op,
      ),
    ).toBe(true);
  });

  it("临时绑定出现在跨帧指令中时不折叠槽位", () => {
    const ir = makeIR([{ op: "load-up", depth: 1, binding: T1 }]);
    expect(shareLocalSlots(ir)).toBe(ir);
  });

  it("常量传播识别每条指令写入的槽位", () => {
    const ir = makeIR(SLOT_INSTRUCTIONS);
    const result = propagateConstants(ir, new Set());
    expect(result.blocks[0]!.instructions.length).toBeGreaterThan(0);
  });
});
