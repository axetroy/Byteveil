import { describe, expect, it } from "vitest";

import {
  collectRuntimeFeatures,
  compile,
  createCoreRuntime,
  createRuntime,
  serialize,
} from "@byteveil/core";

/** 编译单个函数并序列化为字节码。 */
function moduleBytes(source: string, name = "f"): Uint8Array {
  return serialize(
    compile(source, { functionName: name, sourceType: "script" }).module,
  );
}

describe("运行时特性检测与按需组合（P3）", () => {
  it("未定义 class 时不需要类特性", () => {
    const { module } = compile(
      "function f(a){ let s=0; for(let i=0;i<a;i++) s+=i; return s; }",
      { functionName: "f", sourceType: "script" },
    );
    expect(collectRuntimeFeatures(module)).toEqual({ classes: false });
  });

  it("定义 class（含私有成员）时需要类特性", () => {
    const { module } = compile(
      "function f(){ class A { #x=41; get x(){ return this.#x+1; } } return new A().x; }",
      { functionName: "f", sourceType: "script" },
    );
    expect(collectRuntimeFeatures(module)).toEqual({ classes: true });
  });

  it("核心运行时可不含类特性执行普通产物", () => {
    const bytes = moduleBytes(
      "function f(a){ let s=0; for(let i=0;i<a;i++) s+=i; return s; }",
    );
    expect(createCoreRuntime(bytes).call(0, [4], undefined)).toBe(6);
  });

  it("核心运行时对类产物报错，完整运行时正常", () => {
    const bytes = moduleBytes(
      "function f(){ class A { #x=41; get x(){ return this.#x+1; } } return new A().x; }",
    );
    expect(() => createCoreRuntime(bytes).call(0, [], undefined)).toThrow(
      /invalid opcode/,
    );
    expect(createRuntime(bytes).call(0, [], undefined)).toBe(42);
  });
});
