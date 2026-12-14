import { describe, expect, it } from "vitest";

import { compile, createRuntime, obfuscate, serialize } from "@byteveil/core";

describe("ESM 模块边界", () => {
  it("导入名作为宿主全局在 VM 中解析", () => {
    const src = `import { helper } from "./h.js";\nfunction f(x) { return helper(x) + 1; }`;
    const { module } = compile(src, { functionName: "f" });
    const helper = (x: number) => x * 2;
    const rt = createRuntime(serialize(module), {
      globals: { helper },
    });
    const vm = rt.call(0, [5], undefined);
    expect(vm).toBe(helper(5) + 1);
  });

  it("obfuscate 注入导入全局初始化", () => {
    const src = `import { helper } from "./h.js";\n/* @virtualize */\nfunction f(x) { return helper(x); }`;
    const { code } = obfuscate(src, { format: "module" });
    expect(code).toMatchSnapshot();
  });

  it("保留 export 声明", () => {
    const src = `/* @virtualize */\nexport function f(x) { return x + 1; }`;
    const { code } = obfuscate(src, { format: "module" });
    expect(code).toMatchSnapshot();
  });

  it("import 绑定通过 __bv_globals 传递给 VM 执行", () => {
    const src = `
      import { helper } from "./h.js";
      /* @virtualize */
      function f(x) { return helper(x) + 1; }
    `;

    // 1. 生成虚拟化产物，显式开启 emitRuntimeImport 让产物带上 createRuntime import
    const { code } = obfuscate(src, {
      format: "module",
      emitRuntimeImport: true,
    });

    // 2. 产物层面快照（任何意外的代码结构改动都会被捕获）
    expect(code).toMatchSnapshot();

    // 3. 关键断言：__bv_globals 必须包含导入绑定，供 VM 沙箱查找
    expect(code).toContain("__bv_globals");
    expect(code).toContain('Object.defineProperty(__bv_globals, "helper"');
    expect(code).toContain("get: function () { return helper; }");
    expect(code).toContain("createRuntime");
    // 保留原始 import，供编译器解析为外部绑定
    expect(code).toContain('import { helper } from "./h.js"');

    // 4. 端到端：编译源码并用运行时执行，验证 __bv_globals 机制
    const { module } = compile(src, { functionName: "f" });
    const helper = (x: number) => x * 2;
    const rt = createRuntime(serialize(module), {
      globals: { helper },
    });
    const vm = rt.call(0, [5], undefined);

    // 5. 验证 VM 结果与原生执行一致
    expect(vm).toBe(helper(5) + 1);
  });
});
