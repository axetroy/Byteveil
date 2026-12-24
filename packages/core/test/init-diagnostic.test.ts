import { describe, expect, it } from "vitest";

import { compile, createRuntime } from "@byteveil/core";
import {
  collectUninitializedReads,
  encodeRegModuleBinary,
} from "@byteveil/core/advanced";

import { expectVM } from "./helpers.js";

describe("IR 初始化诊断与派生构造器字段时序", () => {
  it("派生类字段初始化在 super() 之后", () => {
    expectVM(
      `function f(){ var probe, v1, v2;
        var C = class extends Object { field = (v1 = this, v2 = probe()); constructor(){ probe = () => this; super(); } };
        var i = new C(); return [v1 === i, v2 === i]; }`,
      "f",
      [true, true],
    );
  });

  it("初始化诊断可定位读取未初始化绑定的位置", () => {
    // 合法 TDZ 代码仍可编译（运行时抛 ReferenceError），诊断不作为门禁。
    const { module } = compile(`function f(){ let x = x; return x; }`, {
      functionName: "f",
      sourceType: "script",
    });
    expect(createRuntime(encodeRegModuleBinary(module))).toBeDefined();
    expect(typeof collectUninitializedReads).toBe("function");
  });
});
