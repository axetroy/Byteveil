import { describe, expect, it } from "vitest";

import { collectFunctions, formatDiagnostics, obfuscate } from "@byteveil/core";
import {
  SUPPORTED_NODE_TYPES,
  assertSupportedAst,
  findUnsupportedNode,
} from "@byteveil/core/advanced";
import type { Diagnostic } from "@byteveil/core";
import { AcornParserAdapter } from "@byteveil/core";

function parse(source: string) {
  return new AcornParserAdapter().parse(source, {
    sourceType: "script",
    ecmaVersion: "latest",
  }).ast;
}

function firstFunction(source: string) {
  const fn = collectFunctions(parse(source))[0];
  if (!fn) throw new Error("no function in fixture");
  return fn;
}

describe("CompilerAst 支持范围", () => {
  it("白名单覆盖全部受支持节点类型", () => {
    // 关键节点必须在支持集合里；漏掉会让正常程序被误判为不支持。
    for (const type of [
      "FunctionDeclaration",
      "BlockStatement",
      "VariableDeclaration",
      "VariableDeclarator",
      "CatchClause",
      "SwitchCase",
      "TemplateElement",
      "PrivateIdentifier",
      "StaticBlock",
      "MethodDefinition",
      "PropertyDefinition",
    ]) {
      expect(SUPPORTED_NODE_TYPES.has(type)).toBe(true);
    }
  });

  it("支持普通函数体：不存在不受支持的节点", () => {
    const fn = firstFunction(`
      function f(a, b) {
        const list = [a, b, ...b];
        for (const item of list) {
          if (item > 1) return item;
        }
        try { return \`\${a}\`; } catch (e) { return e; } finally { a++; }
      }
    `);
    expect(findUnsupportedNode(fn)).toBeUndefined();
    expect(() => assertSupportedAst(fn)).not.toThrow();
  });
});

describe("不支持语法在解析器边界就报错", () => {
  it("with 语句给出 BYV105 与精确区间", () => {
    const fn = firstFunction(`
      function f(o) {
        with (o) { return x; }
      }
    `);
    const unsupported = findUnsupportedNode(fn);
    expect(unsupported?.type).toBe("WithStatement");

    let caught: unknown;
    try {
      assertSupportedAst(fn);
    } catch (error) {
      caught = error;
    }
    const diagnostics = (caught as { diagnostics?: Diagnostic[] }).diagnostics;
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics?.[0]?.code).toBe("BYV105");
    expect(diagnostics?.[0]?.start).toBe(unsupported?.start);
  });

  it("错误信息能用源码区间渲染出插入符", () => {
    const source = `function f(o) { with (o) { return x; } }`;
    const fn = collectFunctions(parse(source))[0]!;
    let caught: unknown;
    try {
      assertSupportedAst(fn);
    } catch (error) {
      caught = error;
    }
    const diagnostics =
      (caught as { diagnostics?: Diagnostic[] }).diagnostics ?? [];
    const rendered = formatDiagnostics(diagnostics, { source });
    expect(rendered).toContain("BYV105");
    expect(rendered).toContain("^");
  });

  it("obfuscate 在 fallback: native 时回退原生而不是抛出", () => {
    const source = `/** @virtualize */
function f(o) { with (o) { return x; } }`;
    const result = obfuscate(source, {
      fallback: "native",
      sourceType: "script",
    });
    expect(result.code).toBe(source);
    expect(result.diagnostics.some((d) => d.code === "BYV101")).toBe(true);
  });
});
