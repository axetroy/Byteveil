import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  collectFunctions,
  compileFunctionNode,
  createRuntime,
  generateRuntime,
  obfuscate,
  serialize,
} from "@byteveil/core";

/** 编译源码中指定名字的函数为字节码。 */
function compileToBytes(source: string, name: string): Uint8Array {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "script",
    ecmaVersion: "latest",
  });
  const fn = collectFunctions(ast).find(
    (f) => f.id && (f.id as { name?: string }).name === name,
  );
  if (!fn) throw new Error(`function ${name} not found`);
  const { module } = compileFunctionNode(fn, 0);
  return serialize(module);
}

/** 在全新 Node 进程中执行产物，返回 stdout。 */
function runInNode(code: string): string {
  const dir = mkdtempSync(join(tmpdir(), "byteveil-bytes-"));
  const file = join(dir, "out.mjs");
  writeFileSync(file, code);
  return execFileSync(process.execPath, [file], { encoding: "utf8" }).trim();
}

describe("Uint8Array 运行时", () => {
  it("obfuscate 默认把字节码嵌入为 Uint8Array 字面量", () => {
    const { code } = obfuscate(
      `/* @virtualize */ function run(){ return 6 * 7; }\nconsole.log(run());`,
    );
    expect(code).toContain("new Uint8Array([");
    expect(runInNode(code)).toBe("42");
  });

  it("minify:false 时内嵌运行时保留可读源码", () => {
    const { code } = obfuscate(
      `/* @virtualize */ function run(){ return 1 + 2; }\nconsole.log(run());`,
      { minify: false },
    );
    expect(code).toContain("function byteveilRuntimeFactory");
    expect(runInNode(code)).toBe("3");
  });

  it("默认压缩内嵌运行时", () => {
    const src = `/* @virtualize */ function run(){ return 1 + 2; }\nconsole.log(run());`;
    const minified = obfuscate(src, { minify: true }).code;
    const readable = obfuscate(src, { minify: false }).code;
    expect(minified.length).toBeLessThan(readable.length);
    expect(minified).not.toContain("function byteveilRuntimeFactory");
    expect(runInNode(minified)).toBe("3");
  });

  it("output=runtimeImport 只 import 运行时（module）", () => {
    const runtimeEntry = pathToFileURL(
      join(import.meta.dirname, "..", "dist", "runtime-entry.js"),
    ).href;
    const { code } = obfuscate(
      `/* @virtualize */ function run(){ return 8; }\nexport const v = run();\nconsole.log(v);`,
      {
        format: "module",
        sourceType: "module",
        output: "runtimeImport",
        runtimeSpecifier: runtimeEntry,
      },
    );
    expect(code).toContain("import { createRuntime }");
    expect(code).not.toContain("function byteveilRuntimeFactory");
    expect(runInNode(code)).toBe("8");
  });

  it("createRuntime 直接用字节码执行", () => {
    const bytes = compileToBytes("function run(a){ return a + 1; }", "run");
    expect(bytes).toBeInstanceOf(Uint8Array);
    const rt = createRuntime(bytes);
    expect(rt.call(0, [41], undefined)).toBe(42);
  });

  it("generateRuntime 接受字节码并生成可运行代码", () => {
    const bytes = compileToBytes("function run(){ return 5; }", "run");
    const source = generateRuntime(bytes);
    const code = `(function () {\n${source}\nconsole.log(__byteveil.call(0, [], undefined));\n})();`;
    expect(runInNode(code)).toBe("5");
  });

  it("obfuscate 可用外部字节码（functionId 指定入口）", () => {
    const bytes = compileToBytes("function run(){ return 9; }", "run");
    const { code } = obfuscate(
      `function run(){ return 9; }\nconsole.log(run());`,
      { bytecode: bytes, functionId: 0 },
    );
    expect(code).toContain("new Uint8Array([");
    expect(runInNode(code)).toBe("9");
  });
});
