import { describe, expect, it } from "vitest";

import { OP, compile, createRuntime, decode, serialize } from "@byteveil/core";
import { collectUsedOpcodes } from "@byteveil/core/advanced";

describe("P0：短跳转（i8 相对）与松弛", () => {
  it("小范围跳转编码为短跳转，语义正确", () => {
    const source =
      "function f(a){ let s=0; for(let i=0;i<a;i++){ if(i%2===0) s+=i; else s-=i; } return s; }";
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
    // 循环体足够大，使回边跳转越过 i8 范围。
    const body = "s+=i;".repeat(60);
    const source = `function f(a){ let s=0; for(let i=0;i<a;i++){ ${body} } return s; }`;
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.JUMP)).toBe(true);
    // sum_{i=0}^{3} 60*i = 60*6 = 360
    expect(createRuntime(serialize(module)).call(0, [4], undefined)).toBe(360);
  });
});
