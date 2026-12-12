import { describe, expect, it } from "vitest";

import {
  collectRuntimeFeatures,
  compile,
  createCoreRuntime,
  createRuntime,
  serialize,
} from "@byteveil/core";

import { classFeatureHandlers } from "../src/runtime/vm/features/classes/index.js";
import { iteratorFeatureHandlers } from "../src/runtime/vm/features/iterators/index.js";
import { methodsFeatureHandlers } from "../src/runtime/vm/features/methods/index.js";

/** 编译单个函数并序列化为字节码。 */
function moduleBytes(source: string, name = "f"): Uint8Array {
  return serialize(
    compile(source, { functionName: name, sourceType: "script" }).module,
  );
}

function moduleOf(source: string) {
  return compile(source, { functionName: "f", sourceType: "script" }).module;
}

const NO_FEATURES = { classes: false, iterators: false, methods: false };

describe("运行时特性检测与按需组合（P3）", () => {
  it("未使用可选特性时均不生效", () => {
    const module = moduleOf(
      "function f(a){ let s=0; for(let i=0;i<a;i++) s+=i; return s; }",
    );
    expect(collectRuntimeFeatures(module)).toEqual(NO_FEATURES);
  });

  it("定义 class（含私有成员）时启用类特性与方法特性", () => {
    const module = moduleOf(
      "function f(){ class A { #x=41; get x(){ return this.#x+1; } } return new A().x; }",
    );
    expect(collectRuntimeFeatures(module)).toEqual({
      classes: true,
      iterators: false,
      methods: true,
    });
  });

  it("使用迭代协议（展开 / 解构 / for-of）时启用迭代器特性", () => {
    expect(
      collectRuntimeFeatures(moduleOf("function f(a){ return [...a]; }")),
    ).toEqual({ ...NO_FEATURES, iterators: true });
    expect(
      collectRuntimeFeatures(
        moduleOf("function f(a){ const [x]=a; return x; }"),
      ),
    ).toEqual({ ...NO_FEATURES, iterators: true });
    expect(
      collectRuntimeFeatures(
        moduleOf("function f(a){ let s=0; for(const x of a) s+=x; return s; }"),
      ),
    ).toEqual({ ...NO_FEATURES, iterators: true });
  });

  it("对象字面量方法使用 super 时启用方法特性但无需类特性", () => {
    const module = moduleOf(
      "function f(){ return { m(){ return super.toString(); } }.m(); }",
    );
    expect(collectRuntimeFeatures(module)).toEqual({
      ...NO_FEATURES,
      methods: true,
    });
  });

  it("核心运行时可不含可选特性执行普通产物", () => {
    const bytes = moduleBytes(
      "function f(a){ let s=0; for(let i=0;i<a;i++) s+=i; return s; }",
    );
    expect(createCoreRuntime(bytes).call(0, [4], undefined)).toBe(6);
  });

  it("核心运行时对类产物报错，注入特性后正常", () => {
    const bytes = moduleBytes(
      "function f(){ class A { #x=41; get x(){ return this.#x+1; } } return new A().x; }",
    );
    expect(() => createCoreRuntime(bytes).call(0, [], undefined)).toThrow(
      /invalid opcode/,
    );
    expect(
      createCoreRuntime(bytes, {
        featureHandlers: {
          ...classFeatureHandlers,
          ...methodsFeatureHandlers,
        },
      }).call(0, [], undefined),
    ).toBe(42);
    expect(createRuntime(bytes).call(0, [], undefined)).toBe(42);
  });

  it("核心运行时对迭代器产物报错，注入迭代器特性后正常", () => {
    const bytes = moduleBytes("function f(a){ return [...a]; }");
    expect(() =>
      createCoreRuntime(bytes).call(0, [[1, 2, 3]], undefined),
    ).toThrow(/invalid opcode/);
    expect(
      createCoreRuntime(bytes, {
        featureHandlers: { ...iteratorFeatureHandlers },
      }).call(0, [[1, 2, 3]], undefined),
    ).toEqual([1, 2, 3]);
    expect(createRuntime(bytes).call(0, [[1, 2, 3]], undefined)).toEqual([
      1, 2, 3,
    ]);
  });
});
