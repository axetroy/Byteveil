/**
 * 全局代码顶层 let / const / class 的 realm 词法环境语义。
 *
 * 这些绑定不在全局对象上，而是按 realm 共享：同一全局对象上先后运行的多个
 * 脚本必须能互相看到对方的词法绑定，并按规范做重声明检查。
 */
import { describe, expect, it } from "vitest";

import {
  AcornParserAdapter,
  compileFunctionNode,
  createRuntime,
  serialize,
} from "@byteveil/core";

const parser = new AcornParserAdapter();

/** 把脚本体包成函数，按 globalCode 语义编译。 */
function compileGlobal(body: string) {
  const program = parser.parse(`function __wrap__(){\n${body}\n}`, {
    ecmaVersion: 2022,
  }).ast as { body: { body: { body: unknown[] } }[] };
  const fn = {
    type: "FunctionDeclaration",
    id: { type: "Identifier", name: "__bv_main" },
    params: [],
    body: { type: "BlockStatement", body: program.body[0].body.body },
  };
  return serialize(compileFunctionNode(fn as never, 0, false, true).module);
}

function run(bytes: string | Uint8Array, globals: object): unknown {
  return createRuntime(bytes, { globals }).call(0, [], globals);
}

describe("realm 全局词法环境", () => {
  it("顶层 let 不作为全局对象属性", () => {
    const globals: Record<string, unknown> = {};
    expect(run(compileGlobal("let x = 1; return typeof x;"), globals)).toBe(
      "number",
    );
    expect(Object.hasOwn(globals, "x")).toBe(false);
  });

  it("同一全局对象上的后续脚本能读到已有词法绑定", () => {
    const globals = {};
    run(compileGlobal("let x = 41;"), globals);
    expect(run(compileGlobal("return x + 1;"), globals)).toBe(42);
  });

  it("跨脚本重复 let / const / class 抛 SyntaxError", () => {
    for (const decl of ["let x = 2;", "const x = 2;", "class x {}"]) {
      const globals = {};
      run(compileGlobal("let x = 1;"), globals);
      expect(() => run(compileGlobal(decl), globals)).toThrow(SyntaxError);
    }
  });

  it("跨脚本 var 与已有 let 冲突抛 SyntaxError", () => {
    const globals = {};
    run(compileGlobal("let x = 1;"), globals);
    expect(() => run(compileGlobal("var x;"), globals)).toThrow(SyntaxError);
  });

  it("初始化前的 typeof 同样抛 ReferenceError（TDZ）", () => {
    const globals = {};
    expect(() =>
      run(compileGlobal("const t = typeof x; let x = 1; return t;"), globals),
    ).toThrow(ReferenceError);
  });
});
