import { describe, expect, it } from "vitest";

import { OP, compile, createRuntime, serialize } from "@byteveil/core";
import { collectUsedOpcodes } from "@byteveil/core/advanced";

describe("IR peephole：丢弃的更新表达式", () => {
  it("语句位置的 a-- 不再保留 dup / pop", () => {
    const source =
      "function f(a){ let r=1; while(a>1){ r*=a; a--; } return r; }";
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const used = collectUsedOpcodes(module);
    expect(used.has(OP.DUP)).toBe(false);
    expect(used.has(OP.POP)).toBe(false);
    // r = 1 * 5 * 4 * 3 * 2 = 120
    expect(createRuntime(serialize(module)).call(0, [5], undefined)).toBe(120);
  });
});
