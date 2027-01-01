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

- **无法 Polyfill 的语言原语**：VM 解释器主循环是生成器（`function*` / `yield`），异步驱动依赖 `async function` / `await`，迭代与私有成员依赖 `Symbol`、`Symbol.iterator`、`Symbol.asyncIterator`、`Symbol.dispose`、`Symbol.for`。宿主必须原生支持这些能力。
- **可通过 Polyfill 补齐的标准库**：`Promise`、`WeakMap`、`Object.setPrototypeOf`、`Reflect.*`、`globalThis`。逐项用途与替代说明见 [快速开始](./getting-started.md) 的「运行时宿主要求」。

## 输出格式与构建工具兼容性

| 输出格式   | 运行时获取方式                                     | 适用场景                           |
| ---------- | -------------------------------------------------- | ---------------------------------- |
| `module`   | `import { createRuntime } from "byteveil/runtime"` | Vite / Rollup / Webpack / 原生 ESM |
| `commonjs` | `require("byteveil/runtime")`                      | Node.js CommonJS / Webpack         |
| `iife`     | 自由变量 `createRuntime`，由调用方在作用域中提供   | `<script>` 标签、单文件分发        |

`@byteveil/plugin` 同时提供 Vite / Rollup 插件（`byteveilPlugin`）与 Webpack 插件（`ByteveilWebpackPlugin`），在转译之后以 `enforce: "post"` 执行。前置转译器需保持 ESM 输出（例如 Babel 设置 `modules: false`），否则注入的运行时 `import` 会成为非法语法。Rollup 中应把插件放在 `plugins` 数组末尾。插件默认以 `import` 方式注入运行时；当前版本的 `runtimeMode: "inline"` 会抛错，需要自包含产物请直接调用 `obfuscate()` 并传入已打包的运行时源码。详见 [构建插件](./plugin.md) 与 [API 参考](./api-reference.md)。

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

- [快速开始](./getting-started.md) - 环境要求与运行时宿主要求明细
- [API 参考（npm 包与入口）](./api-reference.md) - 包入口与运行时引入方式
- [语法支持](./supported-syntax.md) - 按 ECMAScript 版本列出的支持矩阵
- [构建插件](./plugin.md) - Vite / Rollup / Webpack 接入细节
- [常见问题（FAQ）](./faq.md) - CSP 与排障问答
