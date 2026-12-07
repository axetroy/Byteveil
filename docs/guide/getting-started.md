# 快速开始

Byteveil 把一个**受限的 JavaScript 函数**编译成自定义字节码，并生成一个通过栈式虚拟机执行该字节码的 `.js` 文件。它的目标是提高静态分析成本，**不提供密码学意义上的机密性**。

## 环境要求

- Node.js >= 20
- pnpm、npm 或 yarn 之一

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

没有 `@virtualize` 注释时，源码中所有可编译的顶层函数都会成为候选；无法编译的候选默认导致构建失败，也可以通过 `fallback: "native"` 保留原生实现。

## 用 CLI 构建

```bash
byteveil build src.js -o protected.js
```

默认输出 `module` 格式，产物会插入：

```js
import { createRuntime } from "byteveil/runtime";
```

交给 Vite、Rollup、Webpack 等打包器解析即可。若希望产物不包含 `import`，可以使用 `--format iife`，但需要自行提供全局的 `createRuntime`。

## 用 API 构建

```ts
import { obfuscate } from "byteveil";

const source = `
// @virtualize
function add(a, b) {
  return a + b;
}
`;

const { code, diagnostics, runtimeFeatures } = obfuscate(source, {
  format: "module",
  emitRuntimeImport: true,
  fallback: "native",
  seed: 2026,
});

console.log(code);
```

`obfuscate()` 返回的 `code` 已经是完整可运行（或可打包）的源码；`diagnostics` 是诊断列表，`runtimeFeatures` 表示产物实际需要的可选运行时特性。

## 在浏览器里试一试

打开 [Playground](/guide/playground)，可以直接编辑函数、生成虚拟化产物并查看运行输出。整个过程在浏览器本地完成，不会上传代码。

## 下一步

- [命令行（CLI）](/guide/cli)：所有命令与参数
- [编程式 API](/guide/api)：`obfuscate()` 的完整选项
- [构建插件](/guide/plugin)：接入 Vite / Rollup / Webpack
- [语法支持](/guide/supported-syntax)：哪些语法可以虚拟化
