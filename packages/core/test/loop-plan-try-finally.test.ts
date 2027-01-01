import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { expectVMMatchesNative } from "./helpers.js";

describe("LOOP_PLAN try-finally（Approach A）", () => {
  it("纯累加 finally：语义与原生一致", () => {
    const cases = [
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) { try { s += i; } finally { s += 1; } } return s; }",
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) { try { s += i; } finally { s += 2; } } return s; }",
      "function f(n) { let s = 0; try { for (let i = 0; i < n; i++) { try { if (i === 2) throw new Error('x'); s += i; } finally { s += 1; } } } catch (e) { return s; } return s; }",
    ];
    for (const source of cases) {
      expectVMMatchesNative(source, "f", [5]);
    }
  });

  it("进入 LOOP_PLAN", () => {
    const source =
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) { try { s += i; } finally { s += 1; } } return s; }";
    const { ir } = compile(source, { functionName: "f", sourceType: "script" });
    const ops = ir.blocks.flatMap((b) => b.instructions.map((i) => i.op));
    expect(ops).toContain("loop-plan");
  });

  it("finally 累加器绑定不匹配：回退展开路径但语义一致", () => {
    const source =
      "function f(n) { let s = 0; let t = 0; for (let i = 0; i < n; i++) { try { s += i; } finally { t += 1; } } return [s, t]; }";
    const { ir } = compile(source, { functionName: "f", sourceType: "script" });
    const ops = ir.blocks.flatMap((b) => b.instructions.map((i) => i.op));
    expect(ops).not.toContain("loop-plan");
    expectVMMatchesNative(source, "f", [5]);
  });

  it("深层嵌套 try-finally：语义与原生一致", () => {
    const cases = [
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) { try { try { try { s += i; } finally { s += 1; } } finally { s += 10; } } finally { s += 100; } } return s; }",
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) { try { s += i; } catch (e) { s += 1000; } finally { s += 1; } } return s; }",
    ];
    for (const source of cases) {
      expectVMMatchesNative(source, "f", [4]);
    }
  });
});
