import { describe, expect, it } from "vitest";

import { byteveilPlugin } from "../src/index.js";

describe("byteveil 插件：按特性选择运行时入口", () => {
  it("未使用 class 的产物插入精简运行时", () => {
    const plugin = byteveilPlugin();
    const result = plugin.transform(
      "/* @virtualize */ function f(a){ return a + 1; }",
      "/src/a.js",
    );
    expect(result?.code).toContain('from "byteveil/runtime/core"');
  });

  it("定义 class 的产物插入完整运行时", () => {
    const plugin = byteveilPlugin();
    const result = plugin.transform(
      "/* @virtualize */ function f(){ class A { #x = 1; } return new A(); }",
      "/src/b.js",
    );
    expect(result?.code).toContain('from "byteveil/runtime"');
    expect(result?.code).not.toContain("byteveil/runtime/core");
  });

  it("显式 runtimeSpecifier 覆盖自动选择", () => {
    const plugin = byteveilPlugin({ runtimeSpecifier: "custom/runtime" });
    const result = plugin.transform(
      "/* @virtualize */ function f(a){ return a + 1; }",
      "/src/c.js",
    );
    expect(result?.code).toContain('from "custom/runtime"');
  });
});
