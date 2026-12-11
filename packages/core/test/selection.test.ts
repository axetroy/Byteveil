import { describe, expect, it } from "vitest";

import { obfuscate } from "@byteveil/core";

const MIXED = `/* @virtualize */
function add(a, b) { return a + b; }

function untouched(x) { return x * 3; }
`;

describe("selection: annotated（构建插件默认模式）", () => {
  it("只虚拟化被标注的函数，其余保持原生", () => {
    const { code, diagnostics } = obfuscate(MIXED, { selection: "annotated" });

    expect(code).toContain("createRuntime");
    // 被标注的函数替换为包装器，原实现不再出现在产物中。
    expect(code).not.toContain("return a + b;");
    // 未标注的函数原样保留。
    expect(code).toContain("function untouched(x) { return x * 3; }");
    expect(diagnostics.some((d) => d.code === "BYV100")).toBe(true);
  });

  it("没有标注时保持源码不变", () => {
    const source = "function f(a) { return a + 1; }\n";
    const { code, diagnostics } = obfuscate(source, { selection: "annotated" });

    expect(code).toBe(source);
    expect(diagnostics.some((d) => d.code === "BYV102")).toBe(true);
  });

  it("只有 @native 标注时同样保持原生", () => {
    const source = "/* @native */ function f(a) { return a + 1; }\n";
    expect(obfuscate(source, { selection: "annotated" }).code).toBe(source);
  });

  it("不可编译的代码在未标注时不会中断构建", () => {
    const source = "export const mul = (a, b) => a * b;\n";
    expect(obfuscate(source, { selection: "annotated" }).code).toBe(source);
  });

  it("默认 auto 模式保持原有行为（无标注时全量候选）", () => {
    const source = "function f(a) { return a + 1; }\n";
    const { code } = obfuscate(source);

    expect(code).toContain("createRuntime");
  });
});
