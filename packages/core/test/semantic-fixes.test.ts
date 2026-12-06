import { describe, expect, it } from "vitest";

import { compile, createRuntime, disassemble, serialize } from "@byteveil/core";

describe("P0 语义修复", () => {
  it("解构赋值写外层绑定使用 store-up 且语义正确", () => {
    const source =
      "function outer(o){ let x; function f(){ ({x} = o); return x; } return f(); }";
    const { module } = compile(source, {
      functionName: "outer",
      sourceType: "script",
    });
    const text = disassemble(module);
    expect(text).toContain("STORE_UP 1");
    expect(
      createRuntime(serialize(module)).call(0, [{ x: 9 }], undefined),
    ).toBe(9);
  });

  it("对象剩余模式可用于解构赋值", () => {
    const source =
      "function f(o){ let a, rest; ({a, ...rest} = o); return [a, rest]; }";
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    expect(
      createRuntime(serialize(module)).call(
        0,
        [{ a: 1, b: 2, c: 3 }],
        undefined,
      ),
    ).toEqual([1, { b: 2, c: 3 }]);
  });

  it("const 赋值在编译期被拒绝", () => {
    for (const source of [
      "function f(){ const x=1; x=2; }",
      "function f(){ const x=1; ({x}={x:2}); }",
      "function f(){ const x=1; x++; }",
    ]) {
      expect(() =>
        compile(source, { functionName: "f", sourceType: "script" }),
      ).toThrow(/Assignment to constant variable/);
    }
  });

  it("解构赋值中的 const 写入同样被拒绝", () => {
    expect(() =>
      compile("function f(){ const x=1; ({a:{x}}={a:{x:2}}); }", {
        functionName: "f",
        sourceType: "script",
      }),
    ).toThrow(/Assignment to constant variable/);
  });
});
