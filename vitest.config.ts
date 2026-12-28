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
      "tests/**/*.test.mjs",
      // 文档站 Playground 的展示层工具（折叠内嵌运行时、体积格式化）就地测试。
      "docs/.vitepress/theme/**/*.test.ts",
    ],
    environment: "node",
    // 线程池启动比子进程轻；关闭隔离后同 worker 内多个测试文件复用已加载的
    // 模块图，省掉 158 个文件各自重复解析 @byteveil/core 的开销。
    // 约定：测试不得残留宿主全局状态 / mock，修改后必须 try/finally 清理。
    // 覆盖率统计依赖逐文件隔离（非隔离下 V8 覆盖率合并会少算），
    // 所以 `pnpm test:coverage` 显式带 `--isolate`。
    pool: "threads",
    isolate: false,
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
      // CI 借此拦截覆盖率回退。整体锚定在 85%。
      thresholds: {
        statements: 85,
        branches: 85,
        functions: 85,
        lines: 85,
      },
    },
  },
});
