import { describe, expect, it } from "vitest";

import { OP, compile, createRuntime, decode, serialize } from "@byteveil/core";
import { BytecodeBuilder, collectUsedOpcodes } from "@byteveil/core/advanced";

describe("P0：短跳转（i8 相对）与松弛", () => {
  it("小范围跳转编码为短跳转，语义正确", () => {
    // 循环体带调用，不进入程序计划，字节码仍保留条件短跳转。
    const source =
      "function f(a){ let s=0; for(let i=0;i<a;i++){ if(i%2===0) s+=Math.abs(i); else s-=i; } return s; }";
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.JUMP_IF_FALSE_SHORT) || used.has(OP.JUMP_SHORT)).toBe(
      true,
    );
    // i=0..5：0 -1 +2 -3 +4 -5 = -3
    expect(createRuntime(serialize(module)).call(0, [6], undefined)).toBe(-3);
    const decoded = decode(serialize(module));
    expect(createRuntime(serialize(decoded)).call(0, [6], undefined)).toBe(-3);
  });

  it("超范围回边升格为绝对长跳转，仍正确", () => {
    // 循环体超过程序计划上限（64 条指令），保留独立回边；体足够大，
    // 使回边跳转越过 i8 范围。
    const body = "s+=i;".repeat(70);
    const source = `function f(a){ let s=0; for(let i=0;i<a;i++){ ${body} } return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const used = collectUsedOpcodes(module);
    // 回边已融合进 INC_CMP：越过 i8 范围时升格的是 INC_CMP 的长跳转形态，
    // 不再存在独立 JUMP。
    expect(used.has(OP.INC_CMP_LESS_THAN_LOCALS)).toBe(true);
    // sum_{i=0}^{3} 70*i = 70*6 = 420
    expect(createRuntime(serialize(module)).call(0, [4], undefined)).toBe(420);
  });

  it("先升格的短跳转不会破坏后续融合短跳转的 opcode 位置", () => {
    // 两个都会越过 i8 范围的短跳转：第一个是普通跳转，第二个是带
    // opcodePos 的融合比较跳转。第一个升格后必须同步平移第二个的
    // opcodePos，否则第二个升格时会把长 opcode 写回已错位的位置。
    const b = new BytecodeBuilder(2, 1);
    b.beginFunction({ localCount: 4 });
    b.jumpShort("far");
    b.cmpLocalPropShort(
      OP.CMP_LESS_THAN_LOCAL_PROP_SHORT,
      OP.CMP_LESS_THAN_LOCAL_PROP,
      0,
      1,
      0,
      "farCmp",
    );
    for (let i = 0; i < 200; i++) b.pushUndefined();
    b.label("far");
    b.label("farCmp");
    b.endFunction();
    const module = b.build();
    // 第一个跳转升格为 4 字节（2 字节 JUMP + u16 目标），目标跨过 200 个 NOP，高字节非零。
    expect(module.code[2]! | (module.code[3]! << 8)).toBe(411);
    // 融合比较跳转的 opcode 应整体后移 1 字节并替换为 2 字节长 opcode（低字节在前）。
    expect(module.code[4]).toBe(OP.CMP_LESS_THAN_LOCAL_PROP & 0xff);
    expect(module.code[5]).toBe((OP.CMP_LESS_THAN_LOCAL_PROP >>> 8) & 0xff);
    // 第一、二个槽位操作数与 key 索引（operandWidth=1，各 1 字节）。
    expect(Array.from(module.code.slice(6, 9))).toEqual([0, 1, 0]);
  });
});
