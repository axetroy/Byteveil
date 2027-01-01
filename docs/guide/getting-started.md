# 快速开始

Byteveil 把一个**受限的 JavaScript 函数**编译成自定义字节码，并生成一个通过栈式虚拟机执行该字节码的 `.js` 文件。它的目标是提高静态分析成本，**不提供密码学意义上的机密性**。

## 环境要求

- Node.js >= 20
- pnpm、npm 或 yarn 之一

> 仅使用 Byteveil 构建产物需要 Node.js 20+；参与本仓库开发需要 Node.js 26（测试用例使用 `using` / `await using`）。

### 运行时宿主要求

Byteveil 生成的产物依赖宿主（浏览器或 Node.js）提供以下 ECMAScript 语言特性与标准库。默认 `module` 产物通过 `import` 引用 `byteveil/runtime`，也可以显式内嵌打包好的运行时源码；IIFE 产物则由宿主提供全局 `createRuntime`。宿主必须满足下表要求才能正确执行。

#### 运行时版本兼容性

| 环境        | 最低版本 | 说明                                     |
| ----------- | -------- | ---------------------------------------- |
| **Node.js** | 20+      | 与 `package.json` 的 `engines.node` 一致 |
| **Chrome**  | 80+      | 支持 ES2020+ 及 Symbol.asyncIterator     |
| **Firefox** | 78+      | 支持 ES2020+ 及 Symbol.asyncIterator     |
| **Safari**  | 13.1+    | 支持 ES2020+ 及 Symbol.asyncIterator     |
| **Edge**    | 80+      | 支持 ES2020+ 及 Symbol.asyncIterator     |

低于上述版本的浏览器可能缺少 `Symbol.asyncIterator`、`globalThis`、`Promise.allSettled` 等特性，导致 VM 运行时无法正确工作。

#### 无法通过 Polyfill 补齐的能力

**运行时代码本身依赖以下语言层面原语，无法通过 Polyfill 补齐：**

- **Generator（`function*` / `yield`）**：VM 解释器的主循环 `run()` 是一个生成器函数，字节码指令的挂起与恢复通过 `yield` 实现。可用 Babel / SWC 转译降级（需注入 `regeneratorRuntime` 等辅助运行时），详见 [兼容性](./compatibility.md)。
- **Async Function（`async function` / `await`）**：异步函数/生成器的驱动使用 `async function` 和 `Promise` 协作，用于处理 `await` 的挂起恢复与微任务调度。同样可转译降级，但需注入辅助运行时。
- **Proxy**：非严格函数的映射 `arguments` 依赖原生 `Proxy` 陷阱实现单元格双向联动，无法用 JS Polyfill 或转译器等价模拟，宿主必须原生支持。
- **Symbol 原始类型**：迭代协议与私有成员依赖原生 `Symbol` 及其 well-known 符号，core-js 的对象模拟不等价，宿主必须原生支持。

以下特性是语言层面或引擎执行模型的一部分，运行时直接依赖，不建议通过 Polyfill 替代：

| 特性                                 | 版本   | 运行时用途                                                                                                  | 无法 Polyfill 的原因                              |
| ------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **`function*` / `yield` / `yield*`** | ES2015 | VM 解释器本身是生成器，字节码指令通过 `yield` 挂起、通过 `gen.next()` / `gen.throw()` / `gen.return()` 恢复 | 生成器是语言层面的挂起/恢复原语，ES5 没有等价机制 |
| **`async function` / `await`**       | ES2017 | 异步生成器（`async function*`）的暂停/恢复与任务调度                                                        | 需配合生成器与 Promise，ES5 无法等价模拟          |
| **`Symbol` / `Symbol.iterator`**     | ES2015 | 迭代协议（for-of、展开、解构、`IteratorClose`）                                                             | Symbol 是原始类型，ES5 无法创建                   |
| **`Symbol.asyncIterator`**           | ES2018 | 异步迭代协议（`for await...of`）                                                                            | 同上                                              |
| **`Symbol.for`**                     | ES2015 | 跨模块/实例的全局符号注册（如生成器 `.return()` 完成信号）                                                  | 符号注册表是语言层面能力                          |

`Symbol.dispose` / `Symbol.asyncDispose` 与 `SuppressedError`（`using` / `await using` 所需）由 Byteveil 运行时在创建时按需补齐（通过 `Symbol.for` 注册），宿主无需手动 Polyfill。

#### 可通过 Polyfill 补齐

以下宿主 API 属于标准库扩展，若目标环境缺失，可通过 Polyfill 引入：

| 特性                                                                             | 版本   | 运行时用途                                               | Polyfill 备注                                                                                             |
| -------------------------------------------------------------------------------- | ------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **`Promise`**                                                                    | ES2015 | 异步生成器驱动（`spawn()` 返回 Promise，供宿主 `await`） | 社区成熟 Polyfill 众多                                                                                    |
| **`WeakMap`**                                                                    | ES2015 | 私有品牌系统（`#x` 私有字段/方法的实例 → 品牌映射）      | 需配合 `Object.seal`/`Object.freeze`，私有性不如原生强                                                    |
| **`Object.setPrototypeOf`**                                                      | ES2015 | 原型链操作（类继承、方法句柄原型）                       | 可用非标准 `__proto__` 替代，但跨平台不稳定                                                               |
| **`Reflect.get` / `set` / `deleteProperty` / `construct` / `apply` / `ownKeys`** | ES2015 | 属性读写、构造、删除、方法调用                           | 部分可用 `Function.prototype.call`、`delete` 等替代，但 `Reflect.construct`（带 `newTarget`）较难等价替代 |
| **`globalThis`**                                                                 | ES2020 | 运行时获取宿主全局对象                                   | 可用 `window`（浏览器）或 `global`（Node.js）替代，但跨平台需判断                                         |

#### 已广泛支持（无需额外处理）

以下特性在 ES5 及之后的主流环境中均已原生支持，无需关心：

- `Object.defineProperty` / `Object.create` / `Object.getPrototypeOf`
- `Array.prototype.push/pop/splice/slice/indexOf`
- `arguments` 对象
- `try/catch/finally` / `switch` / 正则表达式

#### 语法层面的兼容性

被虚拟化源码中的 `class`、`let`/`const`、箭头函数、模板字符串、解构、默认参数等语法由编译器降级为字节码，宿主无需支持它们。但发布的运行时 JS 本身以 ES2022 为目标构建（含 `class`、`?.`、`??` 等语法），宿主引擎需能解析运行时代码；要支持更老引擎，需连同运行时一起转译并配合 API Polyfill，详见 [兼容性](./compatibility.md)。

## 安装

```bash
pnpm add -D byteveil
# 或
npm install -D byteveil
```

如果需要构建插件：

```bash
pnpm add -D @byteveil/plugin
```

## 标记要虚拟化的函数

在函数前添加 `// @virtualize` 注释。编译器只会虚拟化带注释的函数：

```js
// @virtualize
function checksum(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

console.log(checksum("byteveil"));
```

没有 `@virtualize` 注释时，源码中所有可编译的顶层函数都会成为候选；无法编译的候选默认导致构建失败，也可以通过 `fallback: "native"` 保留原生实现。构建插件默认不处理没有标注的文件：命中 `include` 或带文件级 `@virtualize-file` 时整文件虚拟化，只有函数级 `@virtualize` 时只虚拟化被标注的函数。

## 用 CLI 构建

```bash
byteveil build src.js -o protected.js
```

默认输出 `module` 格式，产物会自动插入：

```js
import { createRuntime } from "byteveil/runtime";
```

交给 Vite、Rollup、Webpack 等打包器解析即可。若希望产物不包含 `import`（例如直接在 `<script>` 标签中使用），请使用 `--format iife`，但需要自行提供全局的 `createRuntime`。

## 用 API 构建

```ts
import { obfuscate } from "byteveil";

const source = `
// @virtualize
function add(a, b) {
  return a + b;
}
`;

const { code, diagnostics } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  fallback: "native",
  seed: 2026,
});

console.log(code);
```

`obfuscate()` 返回的 `code` 已经是完整可运行（或可打包）的源码；`diagnostics` 是诊断列表。

## 在浏览器里试一试

打开 [Playground](/playground)，可以直接编辑函数、生成虚拟化产物并查看运行输出。整个过程在浏览器本地完成，不会上传代码。

## 下一步

- [命令行（CLI）](/guide/cli)：所有命令与参数
- [编程式 API](/guide/api)：`obfuscate()` 的完整选项
- [构建插件](/guide/plugin)：接入 Vite / Rollup / Webpack
- [兼容性](/guide/compatibility)：运行环境、构建工具、CSP 与版本兼容边界
- [语法支持](/guide/supported-syntax)：哪些语法可以虚拟化
- [Test262 无回退门禁](https://github.com/axetroy/Byteveil/blob/main/tests/test262/README.md)：CI 中的语法兼容性回退检查机制
