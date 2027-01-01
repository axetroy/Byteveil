import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  collectFunctions,
  obfuscate,
} from "@byteveil/core";
import { resolveDirective } from "@byteveil/core/advanced";

const adapter = new AcornParserAdapter();

function firstFunction(source: string) {
  const { ast, comments } = adapter.parse(source, {
    sourceType: "module",
    ecmaVersion: "latest",
  });
  const fn = collectFunctions(ast)[0];
  if (!fn) throw new Error("no function found");
  return { fn, comments, source };
}

describe("resolveDirective", () => {
  it("detects @virtualize on the preceding comment", () => {
    const { fn, comments, source } = firstFunction(
      "/* @virtualize */\nfunction add(a, b) { return a + b; }",
    );
    expect(resolveDirective(fn, comments, source)).toBe("virtualize");
  });

  it("detects @native", () => {
    const { fn, comments, source } = firstFunction(
      "// @native\nfunction render() { return 1; }",
    );
    expect(resolveDirective(fn, comments, source)).toBe("native");
  });

  it("attaches across an `export` modifier", () => {
    for (const source of [
      "/* @virtualize */\nexport function add(a) { return a; }",
      "/* @virtualize */ export default function add(a) { return a; }",
    ]) {
      const fn = firstFunction(source).fn;
      const { comments } = firstFunction(source);
      expect(resolveDirective(fn, comments, source)).toBe("virtualize");
    }
  });

  it("ignores the file-level @virtualize-file directive", () => {
    const { fn, comments, source } = firstFunction(
      "/* @virtualize-file */\nfunction add(a, b) { return a + b; }",
    );
    expect(resolveDirective(fn, comments, source)).toBeNull();
  });

  it("returns null when no directive is present", () => {
    const { fn, comments, source } = firstFunction(
      "function add(a, b) { return a; }",
    );
    expect(resolveDirective(fn, comments, source)).toBeNull();
  });

  it("does not attach a distant comment", () => {
    const filler = "\n".repeat(400);
    const { fn, comments, source } = firstFunction(
      `/* @virtualize */${filler}\nfunction add(a) { return a; }`,
    );
    expect(resolveDirective(fn, comments, source)).toBeNull();
  });

  it("does not leak a directive across intervening code", () => {
    const { fn, comments, source } = firstFunction(
      "/* @virtualize */\nfunction a() {}\nfunction b() {}",
    );
    // Resolve for the *second* function; the comment belongs to `a`.
    const functions = collectFunctions(
      adapter.parse(source, { sourceType: "module", ecmaVersion: "latest" })
        .ast,
    );
    const second = functions[1];
    if (!second) throw new Error("no second function");
    expect(resolveDirective(second, comments, source)).toBeNull();
    expect(fn.type).toBe("FunctionDeclaration");
  });

  it("recognizes @virtualize inside a JSDoc block", () => {
    const source = `/**
 * 计算校验和
 * @virtualize
 */
function checksum(x) { return x; }`;
    const { fn, comments } = firstFunction(source);
    expect(resolveDirective(fn, comments, source)).toBe("virtualize");
  });

  it("recognizes @virtualize below a JSDoc block", () => {
    const source = `/**
 * 计算校验和
 */
// @virtualize
function checksum(x) { return x; }`;
    const { fn, comments } = firstFunction(source);
    expect(resolveDirective(fn, comments, source)).toBe("virtualize");
  });

  it("recognizes @virtualize above a JSDoc block", () => {
    const source = `// @virtualize
/**
 * 计算校验和
 */
function checksum(x) { return x; }`;
    const { fn, comments } = firstFunction(source);
    expect(resolveDirective(fn, comments, source)).toBe("virtualize");
  });

  it("prefers the closest directive when multiple comments carry one", () => {
    const source = `// @virtualize
/** @native */
function checksum(x) { return x; }`;
    const { fn, comments } = firstFunction(source);
    expect(resolveDirective(fn, comments, source)).toBe("native");
  });

  it("does not attach a directive across an intervening statement", () => {
    const source = `// @virtualize
/** 普通注释 */
const before = 1;
function checksum(x) { return x + before; }`;
    const { fn, comments } = firstFunction(source);
    expect(resolveDirective(fn, comments, source)).toBeNull();
  });

  it("obfuscate 在 @virtualize 与 JSDoc 组合时都能虚拟化目标函数", () => {
    const sources = [
      `/**
 * 计算校验和
 * @virtualize
 */
function checksum(x) { return x + 1; }`,
      `/**
 * 计算校验和
 */
// @virtualize
function checksum(x) { return x + 1; }`,
      `// @virtualize
/**
 * 计算校验和
 */
function checksum(x) { return x + 1; }`,
    ];
    for (const source of sources) {
      const result = obfuscate(source, { selection: "annotated" });
      expect(
        result.diagnostics.map((d) => d.code),
        source,
      ).toContain("BYV100");
      expect(result.diagnostics[0]?.message, source).toContain(
        "已虚拟化 1 个函数",
      );
      expect(result.code, source).toContain("__byteveil.call");
    }
  });
});
