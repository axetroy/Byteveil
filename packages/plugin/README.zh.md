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
      seed: 2026,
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
      seed: 2026,
    }),
  ],
};
```

### Webpack

```js
// webpack.config.mjs
import { ByteveilWebpackPlugin } from "@byteveil/plugin";

export default {
  entry: "./src/main.js",
  output: { filename: "bundle.js" },
  plugins: [
    new ByteveilWebpackPlugin({
      seed: 2026,
    }),
  ],
};
```

`@byteveil/plugin` 是 ES 模块，请在配置文件里使用 `import`；如需使用 `require`，需要 Node.js 20.19 或更高版本。

## 插件选项

| 选项               | 说明                                                         | 默认值                           |
| ------------------ | ------------------------------------------------------------ | -------------------------------- |
| `include`          | 显式参与虚拟化的模块 id 正则                                 | `undefined`                      |
| `includeMode`      | 命中文件如何虚拟化：`"whole-file"` / `"annotated"`           | `"whole-file"`                   |
| `exclude`          | 跳过的模块 id 正则                                           | `[/node_modules/]`               |
| `format`           | 产物模块格式，只支持 `"module"`                              | `"module"`                       |
| `sourceType`       | 源模块解析方式                                               | `"module"`                       |
| `ecmaVersion`      | ECMAScript 解析版本                                          | `"latest"`                       |
| `fallback`         | 不支持语法的回退策略：`"native"` / `"error"`                 | `"error"`                        |
| `hostBindings`     | 模块顶层绑定的桥接方式：`"bridge"` / `"off"` / `"error"`     | `"bridge"`                       |
| `moduleBody`       | 强制整模块虚拟化                                             | `false`                          |
| `runtimeSpecifier` | 注入运行时 import 使用的模块标识符                           | `"byteveil/runtime"`             |
| `runtimeMode`      | 运行时输出方式：`"import"` / `"inline"`（`inline` 尚未实现） | `"import"`                       |
| `seed`             | Opcode 随机化种子，用于可复现构建                            | `undefined`（等价于 `0`）        |
| `compression`      | 字节码载荷压缩，仅当体积变小时采用                           | `false`                          |
| `aggregate`        | 聚合粒度：`"function"` / `"module"`                          | `"function"`                     |
| `functionName`     | 只处理同名函数                                               | `undefined`                      |
| `obfuscation`      | 字节码层选项，如 `constantPoolShuffle`                       | `{ constantPoolShuffle: false }` |

## 框架变体文件（TypeScript / JSX / Vue）

`.ts`、`.tsx`、`.jsx`、`.vue` 等变体扩展名**不会默认处理**，需配置 `include` 圈定范围。前置转译可能剥离 `/* @virtualize */` 注释，因此 TS / JSX / TSX 建议使用默认的 `includeMode: "whole-file"`，Vue 的 `<script setup>`（无 `lang.ts`）可使用 `includeMode: "annotated"`。Vue SFC 需要配合 `@vitejs/plugin-vue` 使用。详见[构建插件文档](../../docs/guide/plugin.md#框架变体文件typescript--jsx--vue)。

## 更多

- [根 README](../../README.zh.md)：快速开始与 CLI 用法
- [@byteveil/core](../core/)：编译器核心和公共 API
- [构建插件文档](../../docs/guide/plugin.md)：插件选项与集成细节
