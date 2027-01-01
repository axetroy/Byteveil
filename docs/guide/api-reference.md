# API 参考（npm 包与入口）

Byteveil 发布三个 npm 包，均为 ESM（`"type": "module"`），要求 Node.js >= 20。本文按包说明**装哪个、从哪导入、怎么调用**；函数级选项见 [编程式 API](./api.md)，命令选项见 [命令行（CLI）](./cli.md)，插件行为见 [构建插件](./plugin.md)。

## 包与入口总览

| 包名               | 用途                                                       | 导出入口                                                              | 主要导出                                                                                                            |
| ------------------ | ---------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `byteveil`         | 对外主包：CLI + 再导出 `@byteveil/core` 全部公共 API       | `byteveil`、`byteveil/runtime`                                        | `obfuscate`、`compile`、`disassemble`、`createRuntime`；命令 `byteveil`                                             |
| `@byteveil/core`   | 编译器流水线、字节码容器与 VM 运行时核心                   | `@byteveil/core`、`@byteveil/core/runtime`、`@byteveil/core/advanced` | 同上，以及 `serialize`、`decode`、`AcornParserAdapter`、诊断工具                                                    |
| `@byteveil/plugin` | Vite / Rollup / Rolldown / Webpack / Rspack / esbuild 插件 | `@byteveil/plugin`、`@byteveil/plugin/loader`                         | `byteveilPlugin`、`ByteveilWebpackPlugin`、`ByteveilRspackPlugin`、`byteveilEsbuildPlugin`、`ByteveilPluginOptions` |

> `@byteveil/plugin/loader` 是 Webpack / Rspack 插件自动注册的内部 loader，通常不需要手动导入。`byteveilEsbuildPlugin` 处理 TS / JSX 时会按需动态导入 esbuild（可选 peer dependency）。

## 安装

按使用方式选择其一或组合安装：

```bash
pnpm add byteveil            # 使用 CLI、编程式 API 与 byteveil/runtime
pnpm add @byteveil/core      # 只需要编译器 / VM 核心时
pnpm add -D @byteveil/plugin # 在 Vite / Rollup / Rolldown / Webpack / Rspack / esbuild 构建时虚拟化
```

使用 npm 或 yarn 时把 `pnpm add` 换成 `npm install` / `yarn add` 即可。

## `byteveil`（主包与 CLI）

`byteveil` 重新导出了 `@byteveil/core` 的全部稳定公共 API，因此一般只需安装这一个包即可调用 `obfuscate()` / `compile()` / `disassemble()`。

### 命令行

```bash
npx byteveil list src.js                       # 列出函数候选与资格分析
npx byteveil build src.js -o protected.js      # 生成虚拟化产物
npx byteveil inspect protected.js              # 反汇编查看字节码
```

### 编程式调用

```ts
import { obfuscate } from "byteveil";

const { code, diagnostics } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" }, // 产物写入 import { createRuntime } from "byteveil/runtime"
  functionName: "checksum",
  seed: 2026,
});
```

完整选项表与返回值见 [编程式 API](./api.md)。

## `@byteveil/core`（编译器与运行时核心）

适合需要直接操作编译产物、字节码容器或自定义执行桥接的场景。

- `@byteveil/core`：稳定公共 API，包含 `obfuscate`、`compile`、`findVirtualizationCandidates`、`disassemble`、`serialize`、`decode`、`validateModule`、`createRuntime`、`AcornParserAdapter`、诊断构造与格式化等。
- `@byteveil/core/runtime`：与 `byteveil/runtime` 等价的完整运行时入口，导出 `createRuntime`。
- `@byteveil/core/advanced`：IR、字节码构建器、Opcode 映射与 `execute()` / `executeFunction()` 等实现构件；**升级时可能变动，不承诺兼容**。

```ts
import { compile, disassemble } from "@byteveil/core";
import { execute } from "@byteveil/core/advanced";

const { module } = compile(`function add(a, b) { return a + b; }`, {
  functionName: "add",
});

execute(module, { args: [1, 2] }); // 3
console.log(disassemble(module));
```

## `@byteveil/plugin`（构建插件）

Vite / Rollup / Rolldown 使用 `byteveilPlugin()`，Webpack / Rspack 使用 `ByteveilWebpackPlugin` / `ByteveilRspackPlugin`，esbuild 使用 `byteveilEsbuildPlugin()`；它们共享 `ByteveilPluginOptions` 配置，详见 [构建插件](./plugin.md)。

```ts
// vite.config.ts / rollup.config.mjs
import { byteveilPlugin } from "@byteveil/plugin";

export default {
  plugins: [byteveilPlugin({ seed: 2026, fallback: "native" })],
};
```

```js
// webpack.config.mjs
import { ByteveilWebpackPlugin } from "@byteveil/plugin";

export default {
  plugins: [new ByteveilWebpackPlugin({ seed: 2026, fallback: "native" })],
};
```

插件默认只处理带 `@virtualize` / `@virtualize-file` 标注的文件；需要按目录或扩展名批量保护时用 `include` 与 `includeMode` 圈定范围。运行时默认以 `import` 方式注入（`runtimeSpecifier` 默认 `"byteveil/runtime"`）；当前版本的 `runtimeMode: "inline"` 尚未内置打包好的运行时源码，会抛错，需要自包含产物请直接调用 `obfuscate()` 并传入 `runtime: { mode: "inline", source }`。详见 [构建插件](./plugin.md)。

## 运行时入口怎么选

`obfuscate()` 的 `runtime` 选项默认为 `{ mode: "none" }`，即产物只引用自由变量 `createRuntime`，由调用方提供。三种模式：

| 模式                         | 产物如何获得 `createRuntime`                                       | 适用场景                                 |
| ---------------------------- | ------------------------------------------------------------------ | ---------------------------------------- |
| `none`（默认）               | 调用方在作用域中自行提供（例如 `globalThis.createRuntime`）        | IIFE、自定义加载流程、测试               |
| `import`（可配 `specifier`） | `import { createRuntime } from "byteveil/runtime"`（或自定义模块） | ESM / CommonJS 产物、交给打包器解析      |
| `inline`（需传 `source`）    | 直接内嵌已打包的运行时源码，产物自包含                             | 单文件分发、无法额外引入运行时依赖的场景 |

`byteveil/runtime` 与 `@byteveil/core/runtime` 是同一个完整运行时（核心解释器 + 全部语法特性），不按产物拆分精简版本。`runtime: { mode: "import", specifier }` 可替换为自建运行时模块。

## 相关链接

- [兼容性](./compatibility.md) - 运行环境、构建工具、CSP 与版本边界
- [编程式 API](./api.md) - `obfuscate()` 完整选项与返回值
- [命令行（CLI）](./cli.md) - `byteveil` 命令用法
- [构建插件](./plugin.md) - 文件选择、框架变体与插件配置
- [名词解释](./glossary.md) - 字节码、槽位、循环计划等术语
- [语法支持](./supported-syntax.md) - 哪些语法可以虚拟化
