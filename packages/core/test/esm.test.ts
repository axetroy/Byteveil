import { describe, expect, it } from "vitest";

import { compile, executeFunction, obfuscate } from "@byteveil/core";

describe("M4：ESM 模块边界", () => {
  it("导入名作为宿主全局在 VM 中解析", () => {
    const src = `import { helper } from "./h.js";\nfunction f(x) { return helper(x) + 1; }`;
    const { module } = compile(src, { functionName: "f" });
    const helper = (x: number) => x * 2;
    const vm = executeFunction(module, 0, {
      args: [5],
      globalObject: { helper },
    });
    expect(vm).toBe(helper(5) + 1);
  });

  it("obfuscate 注入导入全局初始化", () => {
    const src = `import { helper } from "./h.js";\n/* @virtualize */\nfunction f(x) { return helper(x); }`;
    const { code } = obfuscate(src, { format: "module" });
    expect(code).toContain("__bv_globals");
    expect(code).toContain("helper");
    // 保留原始 import 语句
    expect(code).toContain('import { helper } from "./h.js"');
  });

  it("保留 export 声明", () => {
    const src = `/* @virtualize */\nexport function f(x) { return x + 1; }`;
    const { code } = obfuscate(src, { format: "module" });
    expect(code).toContain("export function f");
  });
});
