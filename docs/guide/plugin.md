# 构建插件

`@byteveil/plugin` 提供 Vite / Rollup 插件函数与 Webpack 插件类。插件只负责对匹配的文件调用 `obfuscate()`，并自动注入运行时 import。

## 安装

```bash
pnpm add -D @byteveil/plugin
```

## Vite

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

## Rollup

```js
// rollup.config.mjs
import { byteveilPlugin } from "@byteveil/plugin";

export default {
  input: "src/index.js",
  output: { file: "dist/index.js", format: "esm" },
  plugins: [byteveilPlugin({ fallback: "native" })],
};
```

## Webpack

```js
// webpack.config.mjs
import { ByteveilWebpackPlugin } from "@byteveil/plugin";

export default {
  plugins: [
    new ByteveilWebpackPlugin({
      seed: 2026,
      fallback: "native",
    }),
  ],
};
```

Webpack 插件在 `PROCESS_ASSETS_STAGE_OPTIMIZE` 阶段处理已生成的 `.js` 资源。

## 匹配文件

默认包含 `.js` / `.mjs`，并排除 `node_modules`。可以覆盖：

```ts
byteveilPlugin({
  include: [/\.js$/],
  exclude: [/node_modules/, /vendor/],
  // 或完全自定义
  test: (id) => id.endsWith(".protected.js"),
});
```

## 运行时按需注入

插件根据产物实际使用的指令选择运行时入口：

- 不使用可选特性：`byteveil/runtime/core`
- 使用部分特性：核心运行时 + 对应 `features/*` 模块
- 使用全部特性：`byteveil/runtime`

因此打包器可以通过 tree-shaking 去掉未使用的特性处理器。如果显式设置 `runtimeSpecifier`，插件会尊重该值而不做自动组合。

## 注意

- 插件不改变源码中的 `@virtualize` 选择逻辑；请给需要保护的目标函数加注释。
- 虚拟化发生在 `transform` 阶段，因此 sourcemap 为 `null`；发布前请在测试环境验证产物行为。
- `fallback: "native"` 适合渐进式接入；严格模式（默认 `error`）会让无法编译的候选直接构建失败。
