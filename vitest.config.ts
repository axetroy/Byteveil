import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const r = (path) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@byteveil/core/advanced": r("./packages/core/src/advanced.ts"),
      "@byteveil/core/runtime": r("./packages/core/src/runtime-entry.ts"),
      "@byteveil/core": r("./packages/core/src/index.ts"),
      byteveil: r("./packages/cli/src/index.ts"),
    },
  },
  test: {
    globalSetup: ["./tests/setup-build.ts"],
    include: [
      "packages/*/test/**/*.test.ts",
      "tests/**/*.test.ts",
      // 文档站 Playground 的展示层工具（折叠内嵌运行时、体积格式化）就地测试。
      "docs/.vitepress/theme/**/*.test.ts",
    ],
    environment: "node",
    server: {
      deps: {
        // 以 Node 原生方式加载构建后的插件，import.meta.resolve 才可用。
        external: ["@byteveil/plugin"],
      },
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["packages/*/src/**/*.ts"],
      exclude: ["**/index.ts", "**/*.d.ts"],
      // 覆盖率门禁：任一指标低于阈值时 `test:coverage` 以非零退出，
      // CI 借此拦截覆盖率回退。整体先锚定在 80%。
      thresholds: {
        statements: 80,
        branches: 80,
        functions: 80,
        lines: 80,
      },
    },
  },
});
