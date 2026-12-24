import { describe, expect, it } from "vitest";

import { AcornParserAdapter } from "@byteveil/core";
import {
  compileRegisterFunctionNode,
  executeFunction,
} from "@byteveil/core/advanced";

import { native, runVM } from "./helpers.js";

/** 解析源码并取出第一个函数声明，按全局代码模式编译执行。 */
function runGlobalCode(source: string, globalObject: object): unknown {
  const { ast } = new AcornParserAdapter().parse(source, {
    sourceType: "script",
    ecmaVersion: "latest",
  });
  const fn = ast.body[0] as never;
  const { module } = compileRegisterFunctionNode(fn, 0, false, true);
  return executeFunction(module, 0, {
    args: [],
    thisValue: globalObject,
    globalObject,
  });
}

describe("全局代码模式", () => {
  it("顶层 var / 函数声明成为不可配置的全局属性并同步写入", () => {
    const globalObject: Record<string, unknown> = {};
    runGlobalCode(
      `function __bv_main(){ var x; function g() { return 2; } x = 3; }`,
      globalObject,
    );
    expect(globalObject.x).toBe(3);
    expect((globalObject.g as () => number)()).toBe(2);
    expect(Object.getOwnPropertyDescriptor(globalObject, "x")).toMatchObject({
      value: 3,
      writable: true,
      enumerable: true,
      configurable: false,
    });
  });

  it("嵌套闭包写入顶层 var 也同步到全局属性", () => {
    const globalObject: Record<string, unknown> = {};
    runGlobalCode(
      `function __bv_main(){ var x = 1; function set() { x = 5; } set(); }`,
      globalObject,
    );
    expect(globalObject.x).toBe(5);
  });

  it("严格模式块级函数在块外不可见", () => {
    const src = `function f() { "use strict"; return typeof g; { function g() {} } }`;
    expect(runVM(src, "f")).toBe("undefined");
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
