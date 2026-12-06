import { describe, expect, it } from "vitest";

import { byteveilPlugin } from "../src/index.js";

describe("@byteveil/plugin", () => {
  it("transform 虚拟化匹配文件", () => {
    const plugin = byteveilPlugin();
    const result = plugin.transform(
      `/* @virtualize */ function add(a, b) { return a + b; }`,
      "foo.js",
    );
    expect(result?.code).toContain("createRuntime");
    expect(result?.code).toMatch(/import\s*\{\s*createRuntime\s*\}/);
  });

  it("跳过不匹配文件", () => {
    const plugin = byteveilPlugin();
    expect(plugin.transform("body{}", "foo.css")).toBeNull();
  });

  it("尊重 include / exclude", () => {
    const plugin = byteveilPlugin({ include: [/\.custom\.js$/] });
    const src = `/* @virtualize */ function add(a, b) { return a + b; }`;
    expect(plugin.transform(src, "a.custom.js")).not.toBeNull();
    expect(plugin.transform(src, "a.js")).toBeNull();
  });
});
