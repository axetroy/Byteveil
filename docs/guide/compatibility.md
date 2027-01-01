# 兼容性

本文汇总 Byteveil 在**运行环境、输出格式与构建工具、CSP、语言语法、版本与 API** 方面的兼容边界。快速上手见 [快速开始](./getting-started.md)，逐版本语法清单见 [语法支持](./supported-syntax.md)。

## 运行环境兼容性

### 编译期（安装与使用 npm 包）

三个 npm 包（`byteveil`、`@byteveil/core`、`@byteveil/plugin`）均为 ESM，且 `engines.node` 要求 **Node.js >= 20**。参与本仓库开发需要 Node.js 26（测试用例使用 `using` / `await using`），但发布产物与运行时本身不依赖 20 之后的新特性。

### 运行期（产物宿主）

虚拟化产物在浏览器或 Node.js 中运行，宿主至少应满足 ES2020 基线：

| 环境        | 最低版本 | 说明                                     |
| ----------- | -------- | ---------------------------------------- |
| **Node.js** | 20+      | 与 `package.json` 的 `engines.node` 一致 |
| **Chrome**  | 80+      | 支持 ES2020+ 及 `Symbol.asyncIterator`   |
| **Firefox** | 78+      | 支持 ES2020+ 及 `Symbol.asyncIterator`   |
| **Safari**  | 13.1+    | 支持 ES2020+ 及 `Symbol.asyncIterator`   |
| **Edge**    | 80+      | 支持 ES2020+ 及 `Symbol.asyncIterator`   |

#### 无法通过 Polyfill 补齐的能力

运行时代码本身依赖以下语言层面原语；其中生成器与 async 可用 Babel / SWC 转译降级（见下节），`Proxy` 与 `Symbol` 原始类型必须宿主原生支持：

| 特性                                 | 版本   | 运行时用途                                                                                                  | 边界说明                                          |
| ------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **`function*` / `yield` / `yield*`** | ES2015 | VM 解释器本身是生成器，字节码指令通过 `yield` 挂起、通过 `gen.next()` / `gen.throw()` / `gen.return()` 恢复 | 语言层面的挂起/恢复原语，可转译降级，需辅助运行时 |
| **`async function` / `await`**       | ES2017 | 异步生成器（`async function*`）的暂停/恢复与任务调度                                                        | 需配合生成器与 Promise，可转译降级，需辅助运行时  |
| **`Proxy`**                          | ES2015 | 非严格映射 `arguments` 的单元格双向联动                                                                     | 陷阱无法用 JS Polyfill 或转译器等价模拟           |
| **`Symbol` / `Symbol.iterator`**     | ES2015 | 迭代协议（for-of、展开、解构、`IteratorClose`）                                                             | Symbol 是原始类型，ES5 无法创建                   |
| **`Symbol.asyncIterator`**           | ES2018 | 异步迭代协议（`for await...of`）                                                                            | 同上                                              |
| **`Symbol.for`**                     | ES2015 | 跨模块/实例的全局符号注册（如生成器 `.return()` 完成信号）                                                  | 符号注册表是语言层面能力                          |

`Symbol.dispose` / `Symbol.asyncDispose` 与 `SuppressedError`（`using` / `await using` 所需）由 `createRuntime()` 在目标 realm 中按需补齐（以 `Symbol.for` 注册），宿主无需手动 Polyfill。

#### 可通过 Polyfill 补齐的标准库

以下宿主 API 属于标准库扩展，若目标环境缺失，可通过 Polyfill 引入：

| 特性                                                                             | 版本   | 运行时用途                                               | Polyfill 备注                                                                                             |
| -------------------------------------------------------------------------------- | ------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **`Promise`**                                                                    | ES2015 | 异步生成器驱动（`spawn()` 返回 Promise，供宿主 `await`） | 社区成熟 Polyfill 众多                                                                                    |
| **`WeakMap`**                                                                    | ES2015 | 私有品牌系统（`#x` 私有字段/方法的实例 → 品牌映射）      | 需配合 `Object.seal`/`Object.freeze`，私有性不如原生强                                                    |
| **`Object.setPrototypeOf`**                                                      | ES2015 | 原型链操作（类继承、方法句柄原型）                       | 可用非标准 `__proto__` 替代，但跨平台不稳定                                                               |
| **`Reflect.get` / `set` / `deleteProperty` / `construct` / `apply` / `ownKeys`** | ES2015 | 属性读写、构造、删除、方法调用                           | 部分可用 `Function.prototype.call`、`delete` 等替代，但 `Reflect.construct`（带 `newTarget`）较难等价替代 |
| **`globalThis`**                                                                 | ES2020 | 运行时获取宿主全局对象                                   | 可用 `window`（浏览器）或 `global`（Node.js）替代，但跨平台需判断                                         |

`atob` / `btoa` 用于非浏览器环境解码 base64 字节码；Node.js 与浏览器均已内置。ES5 及之后主流环境中的 `Object.defineProperty` / `Object.create` / `Array.prototype.push` / `arguments` / `try...catch...finally` 等基础能力无需额外处理。

## 使用 Polyfill 与转译器之后的兼容性

Polyfill 补**标准库 API**（按上表补齐），Babel / SWC / esbuild 等转译器补**语法降级**（包括把生成器和 `async/await` 降级为 ES5 等价代码，需注入 `regeneratorRuntime` / `asyncToGenerator` 等辅助运行时）。两者结合能把兼容范围向下延伸，但仍有硬边界：

### 可以转译降级的部分

`@byteveil/core` 以 `target: "ES2022"` 构建，发布的 `byteveil/runtime` 本身含 `class`、`?.`、`??`、`??=`、`async/await`、`function*` 等语法。若要运行在比 ES2020 更老的引擎上，需要让**运行时源码与虚拟化产物经过同一套转译目标**：

- **Vite**：配置 `build.target` 与 `optimizeDeps.esbuildOptions.target`，并确保 `byteveil/runtime` 不被排除在依赖优化 / 转译之外。
- **Rollup**：在 `plugins` 末尾使用 `@rollup/plugin-babel`，`include` 覆盖 `byteveil/runtime` 与产物模块。
- **Webpack**：`babel-loader` 的 `include` 覆盖 `byteveil/runtime`，且保持 `enforce: "post"` 的 Byteveil loader 在转译之后运行。
- **自定义加载**：也可将转译后的运行时源码通过 `runtime: { mode: "inline", source }` 注入产物。

转译生成器和 `async/await` 需额外引入 `regenerator-runtime` 等辅助运行时；由于 VM 解释器主循环本身就是生成器，降级后解释开销会明显增加。这条路径 Byteveil **未做官方测试**，语义与性能均不承诺，上线前请用差分测试验证。

### 转译与 Polyfill 都无法补齐的部分

上表已列出 `Symbol` / `Proxy` 的硬边界：core-js 的 `Symbol` 是对象模拟，不是原始类型，`Object.getOwnPropertySymbols` 等语义不等价；`Reflect.construct` 的 `newTarget` 等少数内建行为也难以完全等价替代。

| 目标环境                                                       | 需要的处理                                               | 兼容性                    |
| -------------------------------------------------------------- | -------------------------------------------------------- | ------------------------- |
| Node.js 20+、Chrome 80+、Firefox 78+、Safari 13.1+、Edge 80+   | 无需额外处理（资源管理内建由运行时自动补齐）             | ✅ 官方支持               |
| ES2020+ 但缺少部分标准库（裁剪版环境 / 旧 Node 等）            | 补 `Promise` / `WeakMap` / `Reflect.*` / `globalThis` 等 | ✅ 可行                   |
| ES2015–ES2019 引擎（Chrome 49–79、Safari 10–13、Node 6–12 等） | 转译运行时与产物 + 补齐上述 API                          | ⚠️ 理论可行，未做官方验证 |
| 无原生 `Symbol` 或 `Proxy` 的引擎（如 IE11）                   | 转译与 Polyfill 均无法等价补齐                           | ❌ 不支持                 |

## 输出格式与构建工具兼容性

| 输出格式   | 运行时获取方式                                     | 适用场景                           |
| ---------- | -------------------------------------------------- | ---------------------------------- |
| `module`   | `import { createRuntime } from "byteveil/runtime"` | Vite / Rollup / Webpack / 原生 ESM |
| `commonjs` | `require("byteveil/runtime")`                      | Node.js CommonJS / Webpack         |
| `iife`     | 自由变量 `createRuntime`，由调用方在作用域中提供   | `<script>` 标签、单文件分发        |

`@byteveil/plugin` 提供 `byteveilPlugin`（Vite / Rollup / Rolldown）、`ByteveilWebpackPlugin` / `ByteveilRspackPlugin` 与 `byteveilEsbuildPlugin`。前两类在转译之后以 `enforce: "post"` 执行；前置转译器需保持 ESM 输出（例如 Babel 设置 `modules: false`），否则注入的运行时 `import` 会成为非法语法。直接使用 Rollup / Rolldown 时应把插件放在 `plugins` 数组末尾。esbuild 的 `onLoad` 早于自身 TS / JSX 转译，插件内部会按需先转译再虚拟化（esbuild 为可选 peer dependency）。插件默认以 `import` 方式注入运行时；当前版本的 `runtimeMode: "inline"` 会抛错，需要自包含产物请直接调用 `obfuscate()` 并传入已打包的运行时源码。详见 [构建插件](./plugin.md) 与 [API 参考](./api-reference.md)。

## 内容安全策略（CSP）兼容性

VM Runtime 与虚拟化产物**不依赖 `eval` / `new Function`**，可在禁用 `unsafe-eval` 的严格 CSP 下运行（仓库 `packages/core/test/csp-safe.test.ts` 在模拟 CSP 的 realm 中验证自包含产物）。

- 编译期拒绝静态可见的 `eval` / `Function` 引用。
- 运行期动态取得的入口（如 `globalThis["ev" + "al"]`）由 VM 调用守卫按内建函数身份拦截并抛 `EvalError`；守卫不保证覆盖所有反射绕过路径。

详见 [常见问题](./faq.md) 与 [语法支持](./supported-syntax.md) 的边界取舍说明。

## 语法与标准兼容性

- **Parser 能解析 ≠ VM 能执行**：Acorn 以 `ecmaVersion: latest` 解析，但只有 [语法支持](./supported-syntax.md) 标记为 ✅ 的语法会被编译为字节码并在 VM 中执行；遇到不支持的语法会按 `fallback` 策略报错或保留原生。
- **明确不支持**：`with`、`eval` / `Function` 构造器、顶层 `await`、未进入标准的提案语法（如装饰器），以及引用外层函数局部变量（无法桥接）。
- **语义正确性验证**：原生执行与 VM 执行的差分测试、模糊测试，以及 CI 中的 Test262 无回退门禁，保障已支持语法的语义与 JavaScript 标准一致。

## 版本与 API 兼容性

| 范围                                         | 兼容性说明                                                       |
| -------------------------------------------- | ---------------------------------------------------------------- |
| `byteveil`、`@byteveil/core` 主入口          | 稳定公共 API                                                     |
| `byteveil/runtime`、`@byteveil/core/runtime` | 等价的完整运行时入口，需与同版本编译器生成的产物配套             |
| `@byteveil/core/advanced`                    | IR、字节码构建器、`execute()` 等实现构件，不承诺跨版本兼容       |
| `@byteveil/plugin/loader`                    | Webpack 插件自动注册的内部 loader，不建议直接依赖                |
| 字节码容器                                   | 带魔数与 `FORMAT_VERSION`（当前为 31）；解码器只接受相同格式版本 |

字节码格式版本不匹配时，运行时会抛出 `BytecodeFormatError`。因此升级 Byteveil 时应**同步更新编译器与运行时**（包括显式内嵌的运行时源码），不要混用不同版本的字节码与运行时。相同版本、相同 `seed` 与相同输入可得到可复现的映射，但不承诺跨版本字节码字节级一致。

## 相关链接

- [快速开始](./getting-started.md) - 安装与第一个虚拟化产物
- [API 参考（npm 包与入口）](./api-reference.md) - 包入口与运行时引入方式
- [语法支持](./supported-syntax.md) - 按 ECMAScript 版本列出的支持矩阵
- [构建插件](./plugin.md) - Vite / Rollup / Webpack 接入细节
- [常见问题（FAQ）](./faq.md) - CSP 与排障问答
