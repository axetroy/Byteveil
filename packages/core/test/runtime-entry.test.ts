import { describe, expect, it } from "vitest";

import { compile } from "@byteveil/core";
import { encodeRegModuleBinary } from "@byteveil/core/advanced";

import { createRuntime } from "../src/runtime-entry.js";

// 运行时子路径入口：验证再导出层可用，且导出的 createRuntime 与
// `@byteveil/core` 主入口提供的是同一实现（用于 `output: "runtimeImport"`
// 生成的产物 import）。
describe("@byteveil/core/runtime 入口", () => {
  it("再导出 createRuntime 且能执行编译产物", () => {
    expect(typeof createRuntime).toBe("function");

    const bytes = encodeRegModuleBinary(
      compile("function f(a, b) { return a + b; }", {
        functionName: "f",
        sourceType: "script",
      }).module,
    );
    const handle = createRuntime(bytes);
    expect(handle.call(0, [2, 3], undefined)).toBe(5);
  });
});
