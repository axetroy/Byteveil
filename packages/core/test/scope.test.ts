import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  ScopeAnalyzer,
  collectFunctions,
} from "@byteveil/core";

function analyze(source: string) {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "module",
    ecmaVersion: "latest",
  });
  const fn = collectFunctions(ast)[0];
  if (!fn) throw new Error("no function");
  return new ScopeAnalyzer().analyze(fn);
}

describe("作用域分析器", () => {
  const analyzed = analyze(`
    function f(a, b) {
      let x = 1;
      var y = 2;
      { let x = 3; y = x; }
      return a + b + x + y;
    }
  `);

  it("参数绑定到槽位 0..n-1", () => {
    expect(analyzed.params.length).toBe(2);
  });

  it("局部绑定包含 let / var / 内层 let", () => {
    // x, y, 内层 x 共 3 个局部绑定
    expect(analyzed.locals.length).toBe(3);
    expect(analyzed.bindings.size).toBe(5); // 2 参数 + 3 局部
  });

  it("未解析标识符记为全局（null）", () => {
    const globals = analyze(`function g(){ return Math.abs(-1); }`);
    const hasGlobal = [...globals.references.values()].some((b) => b === null);
    expect(hasGlobal).toBe(true);
  });

  it("拒绝非标识符参数", () => {
    expect(() => analyze(`function h(a = 1){ return a; }`)).toThrow(
      /标识符参数/,
    );
  });

  it("拒绝嵌套函数声明", () => {
    expect(() =>
      analyze(
        `function outer(){ function inner(){ return 1; } return inner; }`,
      ),
    ).toThrow(/嵌套函数/);
  });
});
