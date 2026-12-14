/**
 * 编译期「环境逃逸」分析位：函数体内是否创建嵌套函数（flags 位 128）、
 * 本函数是否捕获祖先函数的绑定。
 *
 * 这两个位只影响表示选择，不改变可观察语义；因此测试直接断言编译产物，
 * 并对典型案例做一次 VM / 原生差分，确保「判定为不逃逸」的函数仍能正常执行。
 */
import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";

import { ScopeAnalyzer } from "../src/analysis/scope.js";
import { AcornParserAdapter } from "../src/frontend/parser/acorn-adapter.js";
import { collectFunctions } from "../src/frontend/ast/visitor.js";
import { functionName } from "../src/compile.js";
import { IRBuilder } from "../src/ir/builder.js";
import type { FunctionIR } from "../src/ir/nodes.js";

import { expectVMMatchesNative } from "./helpers.js";

const HAS_NESTED = 128;

/** 编译源码并返回根函数的 flags 与全部函数 flags。 */
function analyze(source: string, name: string) {
  const { module, ir } = compile(source, {
    functionName: name,
    sourceType: "script",
  });
  return { module, ir, flags: module.functions.map((fn) => fn.flags) };
}

/**
 * 绕过 compile 的单目标视图，拿到整棵函数树的 IR。
 *
 * 分析位对子函数同样有意义（子函数才是闭包本身），而 compile 只返回根 IR，
 * 因此这里复用分析器 + 构建器，与 compile.ts 的 lowerFunction 同路径。
 */
function buildTree(source: string, name: string): FunctionIR[] {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "script",
    ecmaVersion: "latest",
  });
  const fn = collectFunctions(ast).find((f) => functionName(f) === name);
  if (!fn) throw new Error(`未找到函数: ${name}`);
  const analyzer = new ScopeAnalyzer();
  analyzer.analyze(fn, false, false);
  return analyzer.allFunctions.map((analyzed) => {
    const builder = new IRBuilder(analyzed, analyzed.fn);
    builder.compileBody();
    return builder.build();
  });
}

describe("嵌套函数分析位（flags 128）", () => {
  it("无嵌套函数的叶子函数不置位", () => {
    const { ir, flags } = analyze(
      "function f(a, b) { let s = a + b; for (let i = 0; i < 3; i++) s += i; return s; }",
      "f",
    );
    expect(ir.hasNestedFunction).toBe(false);
    expect(flags[0]! & HAS_NESTED).toBe(0);
  });

  it("创建箭头函数时置位", () => {
    const { ir, flags } = analyze(
      "function f(a) { const g = () => a + 1; return g(); }",
      "f",
    );
    expect(ir.hasNestedFunction).toBe(true);
    expect(flags[0]! & HAS_NESTED).toBe(HAS_NESTED);
  });

  it("函数声明 / 函数表达式 / 类方法都算嵌套函数", () => {
    const decl = analyze(
      "function f() { function g() { return 1; } return g(); }",
      "f",
    );
    expect(decl.flags[0]! & HAS_NESTED).toBe(HAS_NESTED);

    const expr = analyze(
      "function f() { const g = function () { return 1; }; return g(); }",
      "f",
    );
    expect(expr.flags[0]! & HAS_NESTED).toBe(HAS_NESTED);

    const cls = analyze(
      "function f() { class C { m() { return 1; } } return new C().m(); }",
      "f",
    );
    expect(cls.flags[0]! & HAS_NESTED).toBe(HAS_NESTED);
  });

  it("默认参数里的函数也算（prologue 就可能创建闭包）", () => {
    const { flags } = analyze("function f(cb = () => 1) { return cb(); }", "f");
    expect(flags[0]! & HAS_NESTED).toBe(HAS_NESTED);
  });

  it("子函数自身再嵌套时，父子都置位，叶子不置位", () => {
    const { flags } = analyze(
      "function f() { return function g() { return function h() { return 1; }; }; }",
      "f",
    );
    // 函数表按分析序排列：f=0、g=1、h=2。
    expect(flags[0]! & HAS_NESTED).toBe(HAS_NESTED);
    expect(flags[1]! & HAS_NESTED).toBe(HAS_NESTED);
    expect(flags[2]! & HAS_NESTED).toBe(0);
  });

  it("不创建函数的 for-of / try 结构不置位", () => {
    const { flags } = analyze(
      "function f(arr) { let s = 0; for (const x of arr) { try { s += x; } catch (e) { s -= 1; } } return s; }",
      "f",
    );
    expect(flags[0]! & HAS_NESTED).toBe(0);
  });
});

describe("捕获外层绑定分析位（IR.capturesOuter）", () => {
  it("根函数不捕获外层", () => {
    const { ir } = analyze("function f(a) { return a + 1; }", "f");
    expect(ir.capturesOuter).toBe(false);
  });

  it("闭包读取外层变量时，子函数捕获、父函数不捕获", () => {
    const [outer, inner] = buildTree(
      "function f(a) { return function g() { return a; }; }",
      "f",
    );
    expect(outer!.capturesOuter).toBe(false);
    expect(outer!.hasNestedFunction).toBe(true);
    expect(inner!.capturesOuter).toBe(true);
    expect(inner!.hasNestedFunction).toBe(false);
  });

  it("不引用外层绑定的闭包不捕获，但父函数仍然逃逸", () => {
    const [outer, inner] = buildTree(
      "function f() { return function g() { return 1; }; }",
      "f",
    );
    expect(outer!.hasNestedFunction).toBe(true);
    expect(inner!.capturesOuter).toBe(false);
  });

  it("默认参数里写外层变量也算捕获", () => {
    const [outer, inner] = buildTree(
      "function f(a) { return function g(x = (a = 1)) { return x; }; }",
      "f",
    );
    expect(outer!.capturesOuter).toBe(false);
    expect(inner!.capturesOuter).toBe(true);
  });

  it("没有嵌套函数的函数不会捕获外层", () => {
    const { ir } = analyze(
      "function f(a) { let s = 0; for (let i = 0; i < a; i++) s += i; return s; }",
      "f",
    );
    expect(ir.capturesOuter).toBe(false);
  });
});

describe("分析位不改变可观察语义", () => {
  it("判定为不逃逸的函数与原生一致", () => {
    expectVMMatchesNative(
      "function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i * 2; return s; }",
      "f",
      [10],
    );
  });

  it("判定为逃逸的函数与原生一致", () => {
    expectVMMatchesNative(
      "function f(n) { const out = []; for (let i = 0; i < n; i++) out.push(() => i); return out.map((g) => g()).join(','); }",
      "f",
      [4],
    );
  });
});
