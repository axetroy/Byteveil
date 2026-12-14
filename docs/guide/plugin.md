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

匹配前会剥离查询串，因此 Vite 的 `?v=` / `?t=` / `?import` 仍能正常处理；`?raw` / `?url` / `?worker` / `?inline` 以及 commonjs 代理（`?commonjs-proxy`）不是可编译的 JS，直接跳过。自定义 `test` 同样不会拿到 Rollup 的 `\0` 虚拟模块与资源查询模块。运行时自身带 `/* byteveil:runtime */` 标记，插件在 `transform` 里按标记跳过，不靠安装路径推断。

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

## 运行时注入

插件统一注入完整的 `byteveil/runtime`：核心解释器与全部语法特性一起装配，不再根据产物指令拆出精简入口。如果显式设置 `runtimeSpecifier`，插件会改用该值。

## 选项与默认值

| 选项                              | 默认值                    | 说明                                                                 |
| --------------------------------- | ------------------------- | -------------------------------------------------------------------- |
| `selection`                       | `"annotated"`             | 只虚拟化 `@virtualize` 标注的函数；`"auto"` 恢复「无标注即全量候选」 |
| `format`                          | `"module"`                | 只支持 `"module"`，传其它值直接报错                                  |
| `sourceType`                      | `"module"`                | 源模块按 ES 模块解析                                                 |
| `ecmaVersion`                     | `"latest"`                | 跟随内置 acorn 支持的最高版本                                        |
| `fallback`                        | `"error"`                 | 标注了但编译失败会中断构建；`"native"` 保留原生实现                  |
| `seed`                            | `undefined`（等价于 `0`） | 决定 opcode 编号与常量池置换，同一种子产物稳定                       |
| `compression`                     | `false`                   | 对载荷做 LZSS 压缩，仅在确实变小时采用                               |
| `functionName`                    | `undefined`               | 只处理同名函数，优先级高于 `@virtualize` 注释                        |
| `runtimeSpecifier`                | `"byteveil/runtime"`      | 注入 import 使用的运行时模块标识符                                   |
| `obfuscation.constantPoolShuffle` | `false`                   | 常量池随 `seed` 一起打乱                                             |
| `include`                         | `[/\.(m?js)$/]`           | 参与虚拟化的模块 id                                                  |
| `exclude`                         | `[/node_modules/]`        | 跳过的模块 id                                                        |
| `test`                            | `undefined`               | 自定义匹配函数，设置后忽略 `include` / `exclude`                     |

`runtime`、`bytecode`、`functionId`、`globalCode` 不在插件配置类型中：插件固定把运行时写成 `import`，其余字段只用于编程式调用，传入会得到类型错误，而不是被静默忽略。

## 执行顺序

插件以「后置」方式接入构建流程，确保拿到的是已转译完成的 ESM 代码：

- Vite / Rollup：插件对象带 `enforce: "post"`，`transform` 排在 esbuild 等其它插件的转换之后。
- Webpack：注册的 module rule 带 `enforce: "post"`，loader 在 babel / ts-loader 等普通 loader 之后执行，并且声明了 `cacheable`，源码未变时不会重复编译。

因此前置 loader 需要保持 ESM 输出（例如 babel 的 `modules: false`）；如果前置 loader 已经把模块转成 CommonJS，注入的运行时 `import` 会变成非法语法。直接使用 Rollup 时，请把插件放在 `plugins` 数组末尾。

## 注意

- 插件默认 `selection: "annotated"`：只虚拟化被 `@virtualize` 标注的函数，未标注的模块不会被改写。若确需在无标注时全量候选，显式设置 `selection: "auto"`。
- 只支持 `format: "module"`（默认），传入 `"iife"` 会直接报错：打包器需要保留顶层 `import` / `export`。
- 虚拟化发生在 `transform` / loader 阶段，因此 sourcemap 为 `null`；发布前请在测试环境验证产物行为。
- 编译诊断会转成打包器 warning（`BYV101` 回退原生、`BYV102` 无候选），不会被静默丢弃；编译失败的错误信息包含模块路径。
- 被标注函数引用模块顶层绑定时，插件生成 getter / setter 桥接（`hostBindings`，默认 `"bridge"`）。因此产物必须与这些声明留在同一模块作用域，拆 chunk 或提升声明会让桥接失效。引用外层函数里的局部变量时无法桥接，构建直接失败（`BYV108`；`fallback: "native"` 时保留原生）。
- 已由插件改写过的模块会被识别并跳过，重复注册插件也不会二次虚拟化。
- 模块若自带 `createRuntime` 绑定，插件无法注入运行时并会直接报错，请改名后再接入。
- `fallback: "native"` 适合渐进式接入；严格模式（默认 `error`）会让无法编译的候选直接构建失败。
