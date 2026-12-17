# @byteveil/plugin

[English](./README.md) | 中文

Byteveil 的构建插件包，为 Vite、Rollup、Webpack 提供打包时虚拟化的能力。**默认不处理没有标注的文件**：命中 `include` 或带文件级 `/* @virtualize-file */` 时整文件虚拟化；否则只虚拟化被 `/* @virtualize */` 标注的函数。命中 `include` 的文件可用 `includeMode: "annotated"` 改为只虚拟化标注函数，其余保持原生。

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
    }),
  ],
};
```

## 插件选项

| 选项               | 说明                                         | 默认值               |
| ------------------ | -------------------------------------------- | -------------------- |
| `format`           | 产物模块格式：`module` / `esm` / `iife`      | `"module"`           |
| `runtimeSpecifier` | 注入运行时 import 使用的模块标识符           | `"byteveil/runtime"` |
| `fallback`         | 不支持语法的回退策略：`"native"` / `"error"` | `"native"`           |
| `seed`             | Opcode 随机化种子，用于可复现构建            | 随机                 |

## 更多

- [根 README](../../README.zh.md)：快速开始与 CLI 用法
- [@byteveil/core](../core/)：编译器核心与公共 API
- [构建插件文档](./guide/plugin.md)：插件选项与集成细节
