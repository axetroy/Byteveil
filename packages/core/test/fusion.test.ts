import { describe, expect, it } from "vitest";

import { OP, compile } from "@byteveil/core";
import { collectUsedOpcodes, execute } from "@byteveil/core/advanced";

describe("M5：指令融合", () => {
  it("load-local + 算术常量 融合为 LOAD_LOCAL_*_CONST", () => {
    const src = `function f(a) { return a + 1; }`;
    const { module } = compile(src, { functionName: "f" });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.LOAD_LOCAL_ADD_CONST)).toBe(true);
    expect(execute(module, { args: [41] })).toBe(42);
  });

  it("栈顶值 + 算术常量 融合为 *-CONST", () => {
    const src = `function f(a, b) { return (a * b) + 1; }`;
    const { module } = compile(src, { functionName: "f" });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.ADD_CONST)).toBe(true);
    expect(execute(module, { args: [6, 7] })).toBe(43);
  });

  it("return 前的 load-local / push-const 融合为 RETURN_LOCAL / RETURN_CONST", () => {
    const local = compile(`function f(a) { return a; }`, {
      functionName: "f",
    }).module;
    expect(collectUsedOpcodes(local).has(OP.RETURN_LOCAL)).toBe(true);
    expect(execute(local, { args: [7] })).toBe(7);

    const constant = compile(`function g() { return 3; }`, {
      functionName: "g",
    }).module;
    expect(collectUsedOpcodes(constant).has(OP.RETURN_CONST)).toBe(true);
    expect(execute(constant, { args: [] })).toBe(3);
  });

  it("融合后语义与原生一致（多运算）", () => {
    const src = `function f(a) { return a * 2 - 3; }`;
    const { module } = compile(src, { functionName: "f" });
    expect(execute(module, { args: [5] })).toBe(7);
  });
});
