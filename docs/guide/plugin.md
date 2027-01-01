# 构建插件

`@byteveil/plugin` 支持 Vite / Rollup / Rolldown、Webpack / Rspack 与 esbuild，提供对应插件入口。插件只负责对匹配的文件调用 `obfuscate()`，并自动注入运行时 import。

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

## Rolldown

`byteveilPlugin()` 同样适用于 Rolldown（Vite 8 的底层打包器），放在 `plugins` 数组末尾即可：

```js
// rolldown.config.mjs
import { byteveilPlugin } from "@byteveil/plugin";

export default {
  input: "src/index.js",
  plugins: [byteveilPlugin({ seed: 2026 })],
};
```

## Rspack

`ByteveilRspackPlugin` 复用 Webpack 插件实现，自动注册 `@byteveil/plugin/loader`：

```js
// rspack.config.mjs
import { ByteveilRspackPlugin } from "@byteveil/plugin";

export default {
  plugins: [new ByteveilRspackPlugin({ seed: 2026 })],
};
```

## esbuild

`byteveilEsbuildPlugin()` 在 `onLoad` 阶段完成虚拟化。esbuild 的 `onLoad` 早于其自身的 TS / JSX 转译，因此遇到 `.ts` / `.tsx` / `.jsx` / `.mts` / `.cts` 时，插件会按需动态导入 esbuild 先转成 ESM JS；esbuild 因此是**可选 peer dependency**（仅处理这些变体文件时才需要加载）。`include` 正则会作为 RE2 过滤器传给 esbuild，建议使用 RE2 兼容写法。转译会剥离注释，变体文件请使用默认 `includeMode: "whole-file"`。warning / error 诊断通过 `onEnd` 写入 `result.warnings`。

```js
// build.mjs
import { build } from "esbuild";
import { byteveilEsbuildPlugin } from "@byteveil/plugin";

await build({
  entryPoints: ["src/index.js"],
  bundle: true,
  format: "esm",
  plugins: [byteveilEsbuildPlugin({ seed: 2026, include: [/\.js$/] })],
});
```

## 文件选择

插件默认**不配置 `include`，没有标注的文件不会被处理**。处理顺序如下：

1. 先看文件是否命中显式配置的 `include`。命中后如何虚拟化由 `includeMode` 决定：
   - `"whole-file"`（默认）：整个文件虚拟化，不需要写任何注释。适合「一整类文件全部保护」。
   - `"annotated"`：文件进入编译，但只虚拟化带 `/* @virtualize */` 的函数，其余保持原生。适合「按目录/扩展名圈定范围，再逐个标注」。⚠️ 依赖注释在转译后仍然存在，见下方「框架变体文件」与「注意」里的注释剥离说明。
2. 没有命中文件时，看文件内的标注：
   - `/* @virtualize-file */`：整个文件虚拟化，默认只对 `.js` / `.mjs` 生效（`node_modules` 仍被排除）。
   - `/* @virtualize */`：只虚拟化紧邻该注释的函数，其余函数保持原生。
   - 没有任何标注：文件原样透传。

`includeMode: "annotated"` 不影响文件级 `/* @virtualize-file */`：带该标注的文件始终整文件虚拟化。

```ts
byteveilPlugin({
  include: [/\.js$/],
  exclude: [/node_modules/, /vendor/],
});
```

匹配前会剥离查询串，因此 Vite 的 `?v=` / `?t=` / `?import` 仍能正常处理；`?raw` / `?url` / `?worker` / `?inline` 以及 commonjs 代理（`?commonjs-proxy`）不是可编译的 JS，直接跳过。Rollup 的 `\0` 虚拟模块与资源查询模块始终不处理。运行时自身带 `/* byteveil:runtime */` 标记，插件在 `transform` 里按标记跳过，不靠安装路径推断。

## 框架变体文件（TypeScript / JSX / Vue）

插件在转译之后运行，拿到的是转译完成的 JS，但**模块 id 仍带原始扩展名**。默认候选只匹配 `.js` / `.mjs`，因此 `.ts` / `.tsx` / `.jsx` / `.vue` 等变体文件**不会默认处理**，必须显式配置 `include` 圈定范围：

```ts
byteveilPlugin({
  include: [/\.vue$/], // 处理所有 Vue SFC
  includeMode: "annotated", // 只虚拟化带 @virtualize 的函数
});
```

选择 `includeMode` 时要考虑前置转译对注释的影响（`@virtualize` 必须存活才能生效）：

| 文件                                       | 注释能否存活      | 推荐                                           |
| ------------------------------------------ | ----------------- | ---------------------------------------------- |
| `.ts` / `.mts` / `.cts`（esbuild 转译）    | 会剥离            | 用默认 `"whole-file"` 整文件虚拟化，不依赖注释 |
| `.jsx` / `.tsx`（esbuild 转译）            | 会剥离            | 用默认 `"whole-file"`                          |
| `.vue` 的 `<script setup>`（无 `lang.ts`） | 保留              | 可用 `"annotated"` 逐函数标注                  |
| `.vue` 的 `<script setup lang="ts">`       | 会被 esbuild 剥离 | 去掉 `lang.ts`，或改用 `"whole-file"`          |

覆盖常见变体的 `include` 正则：

```ts
byteveilPlugin({
  // .js / .mjs / .cjs / .ts / .mts / .cts / .jsx / .tsx
  include: [/\.[cm]?[jt]sx?$/],
  // .vue 需单独一条（上面的正则不含字母 v）
  // include: [/\.[cm]?[jt]sx?$/, /\.vue$/],
});
```

`filePathOf` 在匹配前剥离查询串，因此 `.vue?vue&type=script&setup=true&lang.ts` 这类 SFC 子块 id 会按 `.vue` 匹配；`?v=` / `?t=` 等缓存参数同样不影响。但注意 `.cjs`（CommonJS）即便被选中，产物仍按 `format: "module"` 输出 ESM，需确保前置转译已转成 ESM。

Vue SFC 需要配合 `@vitejs/plugin-vue` 使用：插件负责把 `.vue` 编译成 JS，Byteveil 插件（后置）再对编译产物做虚拟化。注意 `@vitejs/plugin-vue` 会把 script 块 id 变成 `App.vue?vue&type=script&setup=true&lang.ts` 这类查询串；匹配前剥离查询串的逻辑保证 `include: [/\.vue$/]` 仍能命中。

如果整文件虚拟化遇到与框架编译产物的桥接冲突（例如 `_sfc_main` 这类由框架注入的顶层绑定），改用 `"annotated"` 只虚拟化标注函数即可绕开。

## 虚拟化范围

插件不再提供 `selection` 选项。选中方式决定虚拟化范围：

```js
// 文件级标注：整个文件进入虚拟化（moduleBody 模式）
/* @virtualize-file */
export function verify(token) {
  return token.length === 32;
}
export function helper(value) {
  return value * 2; // 也会被虚拟化
}
```

```js
// 函数级标注：只虚拟化被标注的函数
/* @virtualize */ // ← 只有这个函数会被虚拟化
export function verify(token) {
  return token.length === 32;
}

export function helper(value) {
  return value * 2; // 无标注 → 保持原生
}
```

文件级指令和函数级指令含义不同：`@virtualize-file` 虚拟化整个文件，`@virtualize` 只选择函数，不会让没有文件级指令的普通文件进入整文件模式。

## 运行时注入

插件统一注入完整的 `byteveil/runtime`：核心解释器与全部语法特性一起装配，不再根据产物指令拆出精简入口。如果显式设置 `runtimeSpecifier`，插件会改用该值。

## 选项与默认值

| 选项                              | 默认值                    | 说明                                                                               |
| --------------------------------- | ------------------------- | ---------------------------------------------------------------------------------- |
| `format`                          | `"module"`                | 只支持 `"module"`，传其它值直接报错                                                |
| `sourceType`                      | `"module"`                | 源模块按 ES 模块解析                                                               |
| `ecmaVersion`                     | `"latest"`                | 跟随内置 acorn 支持的最高版本                                                      |
| `fallback`                        | `"error"`                 | 标注了但编译失败会中断构建；`"native"` 保留原生实现                                |
| `seed`                            | `undefined`（等价于 `0`） | 决定 opcode 编号与常量池置换，同一种子产物稳定                                     |
| `compression`                     | `false`                   | 对载荷做 LZSS 压缩，仅在确实变小时采用                                             |
| `functionName`                    | `undefined`               | 只处理同名函数，优先级高于 `@virtualize` 注释                                      |
| `moduleBody`                      | `false`                   | 显式整模块虚拟化；命中文件或文件级指令本来就按整模块处理                           |
| `hostBindings`                    | `"bridge"`                | 模块顶层绑定的桥接方式：`"bridge"` / `"off"` / `"error"`                           |
| `aggregate`                       | `"function"`              | 聚合粒度：`"function"` 每个函数独立编译；`"module"` 同文件共用一个运行时实例       |
| `runtimeSpecifier`                | `"byteveil/runtime"`      | 注入 import 使用的运行时模块标识符                                                 |
| `runtimeMode`                     | `"import"`                | 运行时输出方式；`"inline"` 尚未内置运行时源码，选用会抛错                          |
| `obfuscation.constantPoolShuffle` | `true`                    | 默认开启；常量池随 `seed` 一起打乱，设 `false` 关闭                                |
| `include`                         | `undefined`               | 显式参与虚拟化的模块 id 正则                                                       |
| `includeMode`                     | `"whole-file"`            | 命中 `include` 的文件：`"whole-file"` 整文件虚拟化；`"annotated"` 只虚拟化标注函数 |
| `exclude`                         | `[/node_modules/]`        | 跳过的模块 id                                                                      |

`runtime`、`bytecode`、`functionId`、`globalCode` 不在插件配置类型中：插件固定把运行时写成 `import`，其余字段只用于编程式调用，传入会得到类型错误，而不是被静默忽略。

`runtimeMode: "inline"` 目前会直接报错：插件包没有携带已打包的运行时源码。需要自包含产物时，请直接调用 `@byteveil/core` 的 `obfuscate()` 并传入 `runtime: { mode: "inline", source }`，其中 `source` 是已打包好、包含 `createRuntime` 的运行时源码。

## 执行顺序

插件以「后置」方式接入构建流程，确保拿到的是已转译完成的 ESM 代码：

- Vite / Rollup / Rolldown：插件对象带 `enforce: "post"`，`transform` 排在 esbuild 等其它插件的转换之后；直接使用 Rollup / Rolldown 时请把插件放在 `plugins` 数组末尾。
- Webpack / Rspack：注册的 module rule 带 `enforce: "post"`，loader 在 babel / ts-loader 等普通 loader 之后执行，并且声明了 `cacheable`，源码未变时不会重复编译。
- esbuild：`onLoad` 在 esbuild 自身 TS / JSX 转译之前运行，因此插件内部先按需转译变体文件再虚拟化。

因此前置 loader 需要保持 ESM 输出（例如 babel 的 `modules: false`）；如果前置 loader 已经把模块转成 CommonJS，注入的运行时 `import` 会变成非法语法。

## 注意

- 插件默认不处理没有标注的文件：命中 `include` 或带文件级 `/* @virtualize-file */` 时整文件虚拟化；只有函数级 `/* @virtualize */` 时只虚拟化被标注的函数。`selection` 和 `test` 选项已移除。
- 只支持 `format: "module"`（默认），传入 `"iife"` 或 `"commonjs"` 会直接报错：打包器需要保留顶层 `import` / `export`。
- 虚拟化发生在 `transform` / loader 阶段，因此 sourcemap 为 `null`；发布前请在测试环境验证产物行为。
- 编译诊断会转成打包器 warning（`BYV101` 回退原生、`BYV102` 无候选），不会被静默丢弃；编译失败的错误信息包含模块路径。
- 插件在转译之后运行。如果前置转译器（如 babel、ts-loader 或 esbuild 配置）剥离了注释，`@virtualize-file` 和 `@virtualize` 都会丢失，annotated 模式会被跳过。请让前置转译保留注释，或改用默认 `"whole-file"` 的 `include`（必要时配合 `functionName`）。TypeScript / JSX / Vue 等变体文件的具体选择见上方「框架变体文件」。
- 被标注函数引用模块顶层绑定时，插件生成 getter / setter 桥接（`hostBindings`，默认 `"bridge"`）。因此产物必须与这些声明留在同一模块作用域，拆 chunk 或提升声明会让桥接失效。引用外层函数里的局部变量时无法桥接，构建直接失败（`BYV108`；`fallback: "native"` 时保留原生）。
- 已由插件改写过的模块会被识别并跳过，重复注册插件也不会二次虚拟化。
- 模块若自带 `createRuntime` 绑定，插件无法注入运行时并会直接报错，请改名后再接入。
- `fallback: "native"` 适合渐进式接入；严格模式（默认 `error`）会让无法编译的候选直接构建失败。
