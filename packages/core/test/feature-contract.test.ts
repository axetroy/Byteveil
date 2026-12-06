import { describe, expect, it } from "vitest";

import {
  RUNTIME_FEATURES,
  collectRuntimeFeatures,
  compile,
  emptyRuntimeFeatures,
  obfuscate,
} from "@byteveil/core";

describe("架构：统一特性契约与按函数虚拟化", () => {
  it("特性表是单一真源，可驱动检测", () => {
    expect(RUNTIME_FEATURES.map((f) => f.key)).toEqual([
      "classes",
      "iterators",
      "methods",
    ]);
    for (const feature of RUNTIME_FEATURES) {
      expect(feature.opcodes.length).toBeGreaterThan(0);
      expect(feature.modulePath).toMatch(/^features\//);
      expect(feature.handlerExport).toMatch(/FeatureHandlers$/);
    }
    expect(emptyRuntimeFeatures()).toEqual({
      classes: false,
      iterators: false,
      methods: false,
    });
    const { module } = compile(
      "function f(){ class A {} return [...[1]] && new A(); }",
      { functionName: "f", sourceType: "script" },
    );
    expect(collectRuntimeFeatures(module)).toEqual({
      classes: true,
      iterators: true,
      methods: true,
    });
  });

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
