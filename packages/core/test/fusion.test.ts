import { describe, expect, it } from "vitest";

import { OP, compile } from "@byteveil/core";
import { collectUsedOpcodes, execute } from "@byteveil/core/advanced";

describe("M5：指令融合", () => {
  it("push-const + 算术 融合为 *-CONST", () => {
    const src = `function f(a) { return a + 1; }`;
    const { module } = compile(src, { functionName: "f" });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.ADD_CONST)).toBe(true);
    expect(Array.from(module.code)).toContain(OP.ADD_CONST);
    expect(execute(module, { args: [41] })).toBe(42);
  });

  it("融合后语义与原生一致（多运算）", () => {
    const src = `function f(a) { return a * 2 - 3; }`;
    const { module } = compile(src, { functionName: "f" });
    expect(execute(module, { args: [5] })).toBe(7);
  });
});
