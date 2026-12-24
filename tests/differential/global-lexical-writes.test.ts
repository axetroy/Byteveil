/**
 * 差分：编译代码对「宿主 realm 全局词法绑定」的读写。
 *
 * 宿主脚本（Test262 harness、页面里的原生 `<script>`）用顶层 `let` / `const`
 * 声明的绑定不在全局对象上，只存在于 realm 的全局词法环境。编译代码必须按
 * 规范读写这些绑定，而不是新建同名全局属性。这里用 node:vm 在主 realm 里
 * 声明绑定，然后对比原生执行与 VM 执行的返回值、异常与副作用。
 */
import vm from "node:vm";
import { describe, expect, it } from "vitest";

import { AcornParserAdapter, createRuntime } from "@byteveil/core";
import {
  compileRegisterFunctionNode,
  encodeRegModuleBinary,
} from "@byteveil/core/advanced";

const parser = new AcornParserAdapter();

/** 把脚本体包成函数，按 globalCode 语义编译。 */
function compileGlobal(body: string) {
  const { ast } = parser.parse(`function __bv_main(){\n${body}\n}`, {
    sourceType: "script",
    ecmaVersion: "latest",
  });
  const fn = ast.body[0] as never;
  return encodeRegModuleBinary(
    compileRegisterFunctionNode(fn, 0, false, true).module,
  );
}

/** 在 VM 的全局对象上执行脚本体。 */
function runVM(body: string, globals: object = {}): unknown {
  return createRuntime(compileGlobal(body), { globals }).call(0, [], globals);
}

/** 原生执行同一段脚本体（与 VM 一样用 globalThis 作为 this）。 */
function runNative(body: string, context?: vm.Context): unknown {
  const source = `(function __bv_main(){\n${body}\n}).call(globalThis);`;
  return context === undefined
    ? vm.runInThisContext(source, { filename: "native.js" })
    : vm.runInContext(source, context, { filename: "native.js" });
}

/** 读取主 realm 的全局词法绑定。 */
function readHostLexical(name: string): unknown {
  return vm.runInThisContext(name, { filename: "read-host-lexical.js" });
}

describe("差分：全局词法绑定的写入", () => {
  it("sloppy 赋值写入宿主 let 绑定，不新建全局属性", () => {
    const name = "__bvHostLexSloppy";
    vm.runInThisContext(`let ${name} = 1;`);
    const body = `${name} = 2; return ${name};`;

    const globals: Record<string, unknown> = {};
    expect(runVM(body, globals)).toBe(2);
    expect(readHostLexical(name)).toBe(2);
    expect(Object.hasOwn(globals, name)).toBe(false);

    // 原生执行同一段代码：结果与副作用一致。
    expect(runNative(body)).toBe(2);
    expect(readHostLexical(name)).toBe(2);
  });

  it("严格模式赋值不误报 ReferenceError", () => {
    const name = "__bvHostLexStrict";
    vm.runInThisContext(`let ${name} = 1;`);
    const body = `"use strict";\n${name} = 5; return ${name};`;

    expect(runVM(body)).toBe(5);
    expect(readHostLexical(name)).toBe(5);
    expect(runNative(body)).toBe(5);
  });

  it("给宿主 const 绑定赋值抛 TypeError", () => {
    const name = "__bvHostLexConst";
    vm.runInThisContext(`const ${name} = 3;`);
    const body = `"use strict";\n${name} = 4; return ${name};`;

    expect(() => runNative(body)).toThrow(TypeError);
    expect(() => runVM(body)).toThrow(TypeError);
    expect(readHostLexical(name)).toBe(3);
  });

  it("真正未声明的名字仍抛 ReferenceError", () => {
    const body = `"use strict";\n__bvNotDeclaredAnywhere = 1; return 1;`;

    expect(() => runNative(body)).toThrow(ReferenceError);
    expect(() => runVM(body)).toThrow(ReferenceError);
  });

  it("delete 宿主 let 绑定返回 false，且绑定保留", () => {
    const name = "__bvHostLexDelete";
    vm.runInThisContext(`let ${name} = 1;`);
    const body = `return delete ${name};`;

    expect(runNative(body)).toBe(false);
    expect(runVM(body)).toBe(false);
    expect(readHostLexical(name)).toBe(1);
  });

  it("delete 本 realm 脚本声明的 let 绑定返回 false", () => {
    const body = `let q = 1; return delete q;`;

    expect(runNative(body)).toBe(false);
    expect(runVM(body)).toBe(false);
  });

  it("delete 可配置的全局属性返回 true 并真正删除", () => {
    const name = "__bvDeletableGlobal";
    // 隐式全局赋值（sloppy）会新建可配置的全局属性，与 `delete` 的 [[Delete]] 对应。
    const body = `${name} = 1; return delete ${name};`;
    const context = vm.createContext({});

    expect(runNative(body, context)).toBe(true);
    expect((context as Record<string, unknown>)[name]).toBeUndefined();

    const globals: Record<string, unknown> = {};
    expect(runVM(body, globals)).toBe(true);
    expect(globals[name]).toBeUndefined();
  });

  it("delete 未声明的名字返回 true", () => {
    const body = `return delete __bvNothingDeclared;`;

    expect(runNative(body)).toBe(true);
    expect(runVM(body)).toBe(true);
  });

  it("sloppy 写入未声明的名字仍创建全局属性", () => {
    const name = "__bvImplicitGlobal";
    const body = `${name} = 9; return ${name};`;

    const globals: Record<string, unknown> = {};
    expect(runVM(body, globals)).toBe(9);
    expect(globals[name]).toBe(9);

    const context = vm.createContext({});
    expect(runNative(body, context)).toBe(9);
    expect((context as Record<string, unknown>)[name]).toBe(9);
  });
});
