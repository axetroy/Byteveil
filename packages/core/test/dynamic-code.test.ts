import { describe, expect, it } from "vitest";

import {
  compile,
  findVirtualizationCandidates,
  obfuscate,
} from "@byteveil/core";

import { runVM } from "./helpers.js";

/**
 * 动态代码（eval / Function 构造器）整体不支持：
 * 静态引用在编译期拒绝，运行期动态取得的入口由 VM 调用守卫抛 EvalError。
 */
function compileError(source: string, name = "f"): string {
  try {
    compile(source, { functionName: name, sourceType: "script" });
  } catch (error) {
    return (error as Error).message;
  }
  return "";
}

describe("动态代码：编译期拒绝", () => {
  const rejected: Array<[string, string]> = [
    ["字面量直接 eval", `function f() { return eval("1 + 2"); }`],
    ["非字面量直接 eval", `function f(s) { return eval(s); }`],
    ["间接 eval", `function f() { var e = eval; return e("1 + 2"); }`],
    ["可选的 eval 调用", `function f(s) { return eval?.(s); }`],
    ["new Function", `function f() { return new Function("return 1")(); }`],
    [
      "嵌套闭包里的 eval",
      `function f() { return function () { return eval("1"); }; }`,
    ],
  ];

  for (const [label, source] of rejected) {
    it(`${label} 抛错`, () => {
      expect(compileError(source)).toMatch(/is not supported/);
    });
  }

  it("eval 与 Function 的报错文案区分开", () => {
    expect(compileError(`function f(s) { return eval(s); }`)).toMatch(
      /eval is not supported/,
    );
    expect(compileError(`function f() { return new Function("1"); }`)).toMatch(
      /Function constructor is not supported/,
    );
  });

  it("非引用位置的同名标识符不受影响", () => {
    const objectKey = `function f() { var o = { eval: 1, Function: 2 }; return o.eval + o.Function; }`;
    expect(compileError(objectKey)).toBe("");
    const methodName = `function f() { var o = { eval() { return 3; } }; return o.eval(); }`;
    expect(compileError(methodName)).toBe("");
    const memberAccess = `function f(o) { return o.eval; }`;
    expect(compileError(memberAccess)).toBe("");
    // `Function` 的只读引用不生成动态代码，允许编译。
    expect(compileError(`function f() { return Function.prototype; }`)).toBe(
      "",
    );
    expect(
      compileError(`function f(fn) { return fn instanceof Function; }`),
    ).toBe("");
  });
});

describe("动态代码：fallback 策略", () => {
  const source = `/* @virtualize */ function f(s) { return eval(s); }`;

  it("fallback: native 保留原生实现并给出 BYV101", () => {
    const result = obfuscate(source, {
      format: "iife",
      sourceType: "script",
      fallback: "native",
    });
    expect(result.code).toContain("eval(s)");
    expect(result.diagnostics.some((d) => d.code === "BYV101")).toBe(true);
  });

  it("fallback: error 中断构建", () => {
    expect(() =>
      obfuscate(source, {
        format: "iife",
        sourceType: "script",
        fallback: "error",
      }),
    ).toThrow(/eval is not supported/);
  });
});

describe("动态代码：运行期守卫", () => {
  it("动态取得的 eval 在调用时抛 EvalError", () => {
    const source = `function f() { return globalThis["ev" + "al"]("1 + 2"); }`;
    expect(() => runVM(source, "f")).toThrow(/eval is not supported/);
  });

  it("动态取得的 Function 在构造时抛 EvalError", () => {
    const source = `function f() { return new (globalThis["Func" + "tion"])("return 1")(); }`;
    expect(() => runVM(source, "f")).toThrow(
      /Function constructor is not supported/,
    );
  });

  it("动态取得的 Function 在调用时抛 EvalError", () => {
    const source = `function f() { var F = globalThis["Func" + "tion"]; return F("return 1")(); }`;
    expect(() => runVM(source, "f")).toThrow(
      /Function constructor is not supported/,
    );
  });

  it("普通宿主函数调用不受影响", () => {
    const source = `function f() { return globalThis["parse" + "Int"]("42"); }`;
    expect(runVM(source, "f")).toBe(42);
  });
});

describe("动态代码：候选报告", () => {
  it("标注 @virtualize 且使用 eval 的函数报告为不可虚拟化", () => {
    const report = findVirtualizationCandidates(
      `/* @virtualize */ function f(s) { return eval(s); }`,
    );
    const fn = report.functions.find((c) => c.name === "f");
    expect(fn?.eligible).toBe(false);
    expect(fn?.reason).toMatch(/eval is not supported/);
    expect(report.diagnostics.some((d) => d.code === "BYV001")).toBe(true);
  });
});
