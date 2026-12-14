import { describe, expect, it } from "vitest";

import { obfuscate } from "@byteveil/core";

describe("架构：按函数虚拟化", () => {
  it("多个 @virtualize 函数全部虚拟化", () => {
    const source =
      "/* @virtualize */ function add(a,b){ return a+b; }\n" +
      "/* @virtualize */ function mul(a,b){ return a*b; }\n";
    const result = obfuscate(source, { format: "module" });
    expect(result.code.match(/var __byteveil\d*=/g)).toHaveLength(2);
    expect(result.code).toContain("function add(");
    expect(result.code).toContain("function mul(");
    expect(result.diagnostics.some((d) => d.code === "BYV100")).toBe(true);
  });

  it("单个函数编译失败时只回退该函数", () => {
    const source =
      "/* @virtualize */ function ok(a){ return a+1; }\n" +
      "/* @virtualize */ function bad(o){ with(o){ return x; } }\n";
    const result = obfuscate(source, {
      format: "iife",
      sourceType: "script",
      fallback: "native",
    });
    expect(result.code).toContain("with(o)");
    expect(result.code.match(/var __byteveil\d*=/g)).toHaveLength(1);
    expect(result.diagnostics.some((d) => d.code === "BYV101")).toBe(true);
    expect(result.diagnostics.some((d) => d.code === "BYV100")).toBe(true);
  });
});
