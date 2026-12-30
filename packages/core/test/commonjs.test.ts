import { describe, expect, it } from "vitest";

import { obfuscate } from "@byteveil/core";

describe("commonjs 输出格式", () => {
  it("运行时通过 require 引入，不生成 import 语句", () => {
    const src = `/* @virtualize */\nfunction add(a, b) { return a + b; }\nconsole.log(add(1, 2));`;
    const { code } = obfuscate(src, {
      format: "commonjs",
      runtime: { mode: "import" },
    });
    expect(code).toContain(
      'const { createRuntime } = require("byteveil/runtime");',
    );
    expect(code).not.toMatch(/^\s*import\s/m);
    expect(code).not.toMatch(
      /\bexport\s+(?:function|default|const|class|\{|\*)/,
    );
  });

  it("使用自定义运行时模块标识符", () => {
    const src = `/* @virtualize */ function f(x) { return x + 1; }`;
    const { code } = obfuscate(src, {
      format: "commonjs",
      runtime: { mode: "import", specifier: "./my-runtime.cjs" },
    });
    expect(code).toContain('require("./my-runtime.cjs")');
  });

  it("把 import 与 export 声明转成 CommonJS", () => {
    const src = `import def, { helper as h } from "./m.cjs";
import * as ns from "./n.cjs";
import "./side.cjs";
export const a = 1;
export function f(x) { return h(x) + a; }
export { a as value };
export default f;
`;
    const { code } = obfuscate(src, { format: "commonjs" });
    expect(code).toContain('require("./m.cjs")');
    expect(code).toContain('require("./n.cjs")');
    expect(code).toContain('require("./side.cjs");');
    expect(code).toContain('Object.defineProperty(exports, "a"');
    expect(code).toContain('Object.defineProperty(exports, "f"');
    expect(code).toContain('Object.defineProperty(exports, "value"');
    expect(code).toContain("exports.default = f;");
    expect(code).toContain('Object.defineProperty(exports, "__esModule"');
    expect(code).not.toMatch(/^\s*import\s/m);
    expect(code).not.toMatch(/^\s*export\s/m);
  });

  it("转换 default 导出、re-export 与 export *", () => {
    const src = `/* @virtualize */
function keep() { return 1; }
export default 42;
export { x as y, default as d } from "./m.cjs";
export * from "./all.cjs";
`;
    const { code } = obfuscate(src, { format: "commonjs" });
    expect(code).toContain("exports.default = (42);");
    expect(code).toContain('Object.defineProperty(exports, "y"');
    expect(code).toContain('require("./m.cjs")');
    expect(code).toContain('require("./all.cjs")');
    expect(code).not.toMatch(/^\s*export\s/m);
  });

  it("保留 CommonJS 源码里的 module.exports 与 require", () => {
    const src = `const helper = require("./h.cjs");\n/* @virtualize */\nfunction f(x) { return helper(x); }\nmodule.exports = { f };`;
    const { code } = obfuscate(src, { format: "commonjs" });
    expect(code).toContain('const helper = require("./h.cjs");');
    expect(code).toContain("module.exports = { f };");
    // 运行时不写 require 时不会自动注入
    expect(code).not.toContain('require("byteveil/runtime")');
  });
});
