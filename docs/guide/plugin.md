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

Webpack 插件会自动注册 `@byteveil/plugin/loader`，在模块进入依赖图之前完成虚拟化，因此注入的运行时 import 会被 webpack 正常解析并打包。源模块应为 ES 模块；CommonJS 模块请先转换为 ESM。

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

## 虚拟化范围

插件默认 `selection: "annotated"`：**只虚拟化被 `@virtualize` 标注的函数**。没有标注的模块原样透传，不会进入编译流程；同一模块里未被标注的函数也保持原生实现。

```js
/* @virtualize */ // ← 只有这个函数会被虚拟化
export function verify(token) {
  return token.length === 32;
}

export function helper(value) {
  return value * 2; // 无标注 → 保持原生
}
```

需要恢复编译器的「无标注时全量候选」行为时，显式设置 `selection: "auto"`：

```ts
byteveilPlugin({ selection: "auto" });
```

## 运行时按需注入

插件根据产物实际使用的指令选择运行时入口：

- 不使用可选特性：`byteveil/runtime/core`
- 使用部分特性：核心运行时 + 对应 `features/*` 模块
- 使用全部特性：`byteveil/runtime`

因此打包器可以通过 tree-shaking 去掉未使用的特性处理器。如果显式设置 `runtimeSpecifier`，插件会尊重该值而不做自动组合。

## 注意

- 插件默认 `selection: "annotated"`：只虚拟化被 `@virtualize` 标注的函数，未标注的模块不会被改写。若确需在无标注时全量候选，显式设置 `selection: "auto"`。
- 插件默认以 `module` 格式输出，保留顶层 `import` / `export`；Vite、Rollup 与 Webpack 的源模块都应为 ES 模块。
- 虚拟化发生在 `transform` / loader 阶段，因此 sourcemap 为 `null`；发布前请在测试环境验证产物行为。
- `fallback: "native"` 适合渐进式接入；严格模式（默认 `error`）会让无法编译的候选直接构建失败。
