import { describe, expect, it } from "vitest";

import { OP, type Opcode } from "@byteveil/core";
import { BytecodeBuilder, execute } from "@byteveil/core/advanced";

// 旧版算术累加融合指令已不再由编译器发出，但运行时仍保留兼容实现。
// 这些用例直接构造旧字节码，确认历史产物在运行时保持原有语义。

function run(
  build: (b: BytecodeBuilder) => void,
  args: unknown[] = [],
): unknown {
  const b = new BytecodeBuilder();
  b.beginFunction({ name: "f", paramCount: args.length, localCount: 2 });
  build(b);
  b.endFunction();
  return execute(b.build(), { args });
}

describe("旧版算术累加融合指令兼容", () => {
  const binaryCases: Array<[Opcode, (a: number, b: number) => number]> = [
    [OP.ADD_ACCUMULATE_LOCAL, (a, b) => a + b],
    [OP.SUB_ACCUMULATE_LOCAL, (a, b) => a - b],
    [OP.MUL_ACCUMULATE_LOCAL, (a, b) => a * b],
    [OP.DIV_ACCUMULATE_LOCAL, (a, b) => a / b],
    [OP.MOD_ACCUMULATE_LOCAL, (a, b) => a % b],
  ];

  it("*-accumulate-local 按原顺序计算并写回目标槽位", () => {
    for (const [opcode, compute] of binaryCases) {
      const result = run(
        (b) => {
          b.accumLocals(opcode, 0, 1);
          b.loadLocal(0).return_();
        },
        [10, 3],
      );
      expect(result).toBe(compute(10, 3));
    }
  });

  const constCases: Array<[Opcode, (a: number, b: number) => number]> = [
    [OP.ADD_CONST_ACCUMULATE_LOCAL, (a, b) => a + b],
    [OP.SUB_CONST_ACCUMULATE_LOCAL, (a, b) => a - b],
    [OP.MUL_CONST_ACCUMULATE_LOCAL, (a, b) => a * b],
    [OP.DIV_CONST_ACCUMULATE_LOCAL, (a, b) => a / b],
    [OP.MOD_CONST_ACCUMULATE_LOCAL, (a, b) => a % b],
  ];

  it("*-const-accumulate-local 从常量池读取右操作数", () => {
    for (const [opcode, compute] of constCases) {
      const result = run(
        (b) => {
          const constIndex = b.addConstant(3);
          b.accumLocals(opcode, 0, constIndex);
          b.loadLocal(0).return_();
        },
        [10],
      );
      expect(result).toBe(compute(10, 3));
    }
  });
});
