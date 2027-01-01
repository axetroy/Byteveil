// @ts-check
import eslint from "@eslint/js";
import prettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/coverage/**",
      "**/node_modules/**",
      "**/*.tsbuildinfo",
      "docs/.vitepress/cache/**",
      // 文档站内嵌运行时由 scripts/bundle-runtime.mjs 生成，非源码，不参与 lint。
      "docs/.vitepress/theme/components/runtime-inline.js",
      "test262/**",
      "tests/fixtures/**",
      // 模糊测试失败时写入的复现产物，非源码。
      "tests/.tmp/**",
      // 本地工作副本（.kilo/worktrees/*）里是同一仓库的另一份拷贝，
      // 不参与本工作区的 lint，否则会把旧代码的问题算到当前提交上。
      "**/.kilo/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "prefer-const": "error",
      "no-var": "error",
      eqeqeq: ["error", "always"],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      // ESLint 10 新增规则：编译器中大量使用「循环开头复位 changed=false、
      // 末尾按条件置 true」的迭代模式，以及分配块 ID 后自增，均会误报。
      "no-useless-assignment": "off",
    },
  },
  {
    // CLI may print to the terminal freely.
    files: ["packages/cli/**/*.ts"],
    rules: {
      "no-console": "off",
    },
  },
  {
    files: ["**/*.ts"],
    rules: {
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
  {
    // Webpack loader 以 CommonJS 形式发布，由 webpack 的 loader runner 加载。
    files: ["**/*.cjs"],
    languageOptions: {
      sourceType: "commonjs",
      globals: {
        module: "readonly",
        exports: "readonly",
        require: "readonly",
      },
    },
  },
  {
    // Node.js 全局（CLI / 基准脚本 / 构建期代码）。
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
        performance: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        TextDecoder: "readonly",
        TextEncoder: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
        structuredClone: "readonly",
        atob: "readonly",
        btoa: "readonly",
        Buffer: "readonly",
        globalThis: "readonly",
      },
    },
  },
  prettier,
);
