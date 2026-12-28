import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { obfuscate } from "@byteveil/core";

const root = join(import.meta.dirname, "..", "..", "..");
const inlineRuntimePath = join(
  root,
  "docs/.vitepress/theme/components/runtime-inline.js",
);

function loadInlineRuntime(): string {
  if (!existsSync(inlineRuntimePath)) {
    execFileSync(process.execPath, ["scripts/bundle-runtime.mjs"], {
      cwd: root,
      stdio: "ignore",
    });
  }
  return readFileSync(inlineRuntimePath, "utf8");
}

/** 在模拟 CSP no-unsafe-eval 的 realm 中执行自包含产物。 */
function runUnderCsp(code: string, setup: string, logs: string[]): vm.Context {
  const context = vm.createContext({
    // 浏览器全局自带 atob/btoa；vm 上下文需显式提供，以便运行时解码 base64 字节码。
    atob,
    btoa,
    console: { log: (...args: unknown[]) => logs.push(args.join(" ")) },
  });
  // 浏览器严格 CSP 下 eval 与 Function 构造器调用会抛 EvalError；这里等价模拟。
  vm.runInContext(
    `globalThis.eval = function () { throw new EvalError("CSP: unsafe-eval"); };
     globalThis.Function = function () { throw new EvalError("CSP: unsafe-eval"); };
     ${setup}`,
    context,
  );
  vm.runInContext(code, context);
  return context;
}

describe("CSP 安全（不依赖动态代码执行）", () => {
  it("内嵌运行时不含 new Function / eval 调用", () => {
    const source = loadInlineRuntime();
    expect(source).not.toMatch(/new\s+Function\b/);
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/\(0\s*,\s*eval\)/);
  });

  it("产物静态生成宿主词法桥接与非严格 arguments 工厂", () => {
    const { code } = obfuscate(
      `/* @virtualize */ function f(){ __bvHostLex = 1; return arguments[0]; }\nf(1);`,
      {
        format: "iife",
        runtime: { mode: "inline", source: loadInlineRuntime() },
      },
    );
    expect(code).toMatch(/hostLexicalBridge:\s*__bv_lex/);
    expect(code).toMatch(/sloppyArgumentsFactory:\s*__bv_sloppy_args/);
    expect(code).not.toMatch(/new\s+Function\b/);
    expect(code).not.toMatch(/\(0\s*,\s*eval\)/);
  });

  it("禁用 eval / Function 后 arguments、宿主词法绑定与位运算链仍正确", () => {
    const source = `
      /* @virtualize */ function sumArgs() {
        var s = 0;
        for (var i = 0; i < arguments.length; i++) s += arguments[i];
        return s + ":" + Object.prototype.toString.call(arguments);
      }
      /* @virtualize */ function bits(a, b) {
        a = a & b; a = a | 3; a = a ^ 1;
        return a;
      }
      /* @virtualize */ function touchHostLex() {
        __bvCspHostLex = __bvCspHostLex + 1;
        return __bvCspHostLex;
      }
      console.log(sumArgs(1, 2, 3), bits(5, 6), touchHostLex());
    `;
    const { code } = obfuscate(source, {
      format: "iife",
      runtime: { mode: "inline", source: loadInlineRuntime() },
    });
    const logs: string[] = [];
    const context = runUnderCsp(code, "let __bvCspHostLex = 7;", logs);
    expect(logs).toEqual(["6:[object Arguments] 6 8"]);
    // 宿主词法绑定被真正更新，而不是新建全局属性。
    expect(vm.runInContext("__bvCspHostLex", context)).toBe(8);
  });
});
