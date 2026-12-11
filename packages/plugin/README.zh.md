# @byteveil/plugin

[English](./README.md) | 中文

Byteveil 的构建插件包，为 Vite、Rollup、Webpack 提供打包时自动虚拟化的能力。插件按 `RuntimeFeatureSet` 选择运行时入口，**默认只虚拟化被 `@virtualize` 标注的函数**（`selection: "annotated"`）：未标注的模块原样透传，同模块内未被标注的函数保持原生。

## 安装

```bash
pnpm add -D @byteveil/plugin
# 或
npm install -D @byteveil/plugin
```

## 基本用法

### Vite

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { byteveilPlugin } from "@byteveil/plugin";

export default defineConfig({
  plugins: [
    byteveilPlugin({
      format: "module",
      emitRuntimeImport: true,
      fallback: "native",
    }),
  ],
});
```

### Rollup

```ts
// rollup.config.ts
import { byteveilPlugin } from "@byteveil/plugin";

export default {
  input: "src/main.js",
  output: { file: "bundle.js", format: "esm" },
  plugins: [
    byteveilPlugin({
      format: "esm",
      emitRuntimeImport: true,
    }),
  ],
};
```

### Webpack

```ts
// webpack.config.js
const { byteveilPlugin } = require("@byteveil/plugin");

module.exports = {
  entry: "./src/main.js",
  output: { filename: "bundle.js" },
  plugins: [
    byteveilPlugin.webpack({
      format: "module",
      emitRuntimeImport: true,
    }),
  ],
};
```

## 插件选项

| 选项                | 说明                                         | 默认值     |
| ------------------- | -------------------------------------------- | ---------- |
| `format`            | 产物模块格式：`module` / `esm` / `iife`      | `"module"` |
| `emitRuntimeImport` | 是否在产物中插入运行时 import                | `true`     |
| `fallback`          | 不支持语法的回退策略：`"native"` / `"error"` | `"native"` |
| `seed`              | Opcode 随机化种子，用于可复现构建            | 随机       |

## 更多

- [根 README](../../README.zh.md)：快速开始与 CLI 用法
- [@byteveil/core](../core/)：编译器核心与公共 API
- [构建插件文档](./guide/plugin.md)：插件选项与集成细节
