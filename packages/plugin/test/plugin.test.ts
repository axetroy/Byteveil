import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { byteveilPlugin } from "../src/index.js";

const PLAIN = "/* @virtualize */ function f(a){ return a + 1; }";
const ITER = "/* @virtualize */ function f(a){ return [...a]; }";
const CLASS =
  "/* @virtualize */ function f(){ class A { #x = 1; } return new A(); }";
const BOTH =
  "/* @virtualize */ function f(a){ class A { #x = 1; } return [...a] && new A(); }";
const METHODS =
  "/* @virtualize */ function f(){ return { m(){ return super.toString(); } }.m(); }";

describe("byteveil 插件：按特性选择运行时入口", () => {
  it("无可选特性时插入精简运行时", () => {
    const result = byteveilPlugin().transform(PLAIN, "/src/a.js");
    expect(result?.code).toContain('from "byteveil/runtime/core"');
    expect(result?.code).toContain("createCoreRuntime as createRuntime");
  });

  it("仅迭代器特性时组合核心 + 迭代器模块", () => {
    const result = byteveilPlugin().transform(ITER, "/src/iter.js");
    expect(result?.code).toContain('from "byteveil/runtime/core"');
    expect(result?.code).toContain('from "byteveil/runtime/features/iterator"');
    expect(result?.code).not.toContain("features/class");
  });

  it("仅类特性时组合核心 + 类模块", () => {
    const result = byteveilPlugin().transform(CLASS, "/src/cls.js");
    expect(result?.code).toContain('from "byteveil/runtime/core"');
    expect(result?.code).toContain('from "byteveil/runtime/features/class"');
    expect(result?.code).not.toContain("features/iterator");
  });

  it("仅方法 / super 特性时组合核心 + 方法模块", () => {
    const result = byteveilPlugin().transform(METHODS, "/src/methods.js");
    expect(result?.code).toContain('from "byteveil/runtime/core"');
    expect(result?.code).toContain('from "byteveil/runtime/features/methods"');
    expect(result?.code).not.toContain("features/class");
  });

  it("全部特性时使用预组合的完整运行时", () => {
    const result = byteveilPlugin().transform(BOTH, "/src/both.js");
    expect(result?.code).toContain('from "byteveil/runtime"');
    expect(result?.code).not.toContain("byteveil/runtime/core");
  });

  it("忽略 Byteveil 自身运行时模块", () => {
    const runtimeId = join(
      import.meta.dirname,
      "..",
      "..",
      "core",
      "dist",
      "runtime-entry.js",
    );
    expect(byteveilPlugin().transform(PLAIN, runtimeId)).toBeNull();
  });

  it("忽略打包器内部虚拟模块", () => {
    const result = byteveilPlugin().transform(PLAIN, "\0rolldown/runtime.js");
    expect(result).toBeNull();
  });

  it("默认保留 ES 模块的 export 语法", () => {
    const result = byteveilPlugin().transform(
      "/* @virtualize */ export function f(a){ return a + 1; }",
      "/src/esm.js",
    );
    expect(result?.code).toContain("export function f");
    expect(result?.code).not.toMatch(/^\(function/);
  });

  it("显式 runtimeSpecifier 覆盖自动选择", () => {
    const result = byteveilPlugin({
      runtimeSpecifier: "custom/runtime",
    }).transform(PLAIN, "/src/c.js");
    expect(result?.code).toContain('from "custom/runtime"');
  });
});
