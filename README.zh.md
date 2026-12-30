# Byteveil

[English](./README.md) | 中文

> JavaScript 字节码虚拟化 / 混淆引擎。把受限的 JS 函数子集编译为自定义字节码，嵌入栈式 VM Runtime，使保护逻辑运行在自包含的 `.js` 产物中。目标是**提高静态分析成本，不提供密码学意义上的机密性**。

## 🎯 为什么选择 Byteveil？

**经过了充分测试的语义虚拟化。** Byteveil 的 VM 经过与 [ECMAScript Test262 合规测试套件](https://github.com/tc39/test262) 的差分测试，官方项目使用 `tests/test262/baseline.json` 作为合规基准——该基准包含 21,220 个测试用例，作为合规性 benchmark。

| 指标            | 状态                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------- |
| ✅ **通过率**   | **100%** 的项目 Test262 基线（21,220 个测试通过）                                               |
| 🛡️ **行为差异** | 通过 test262 runner 跟踪；任何通过计数的减少都会被标记为 regression，并按项目贡献指南进行处理。 |

基线确保了标注函数的可靠语义虚拟化。VM 有意约束某些 ES 特性，是为了专注于目标：让静态分析更难，而不是重新实现完整语言。

**CSP 安全运行时。** VM Runtime 与虚拟化产物不依赖 `eval` / `new Function`，可在禁止 `unsafe-eval` 的严格内容安全策略（CSP）下运行。

## 用在哪里

当需要将部分 JS 逻辑“藏”在产品里、提高逆向与静态分析难度时使用：

- 前端 Web 应用中的核心算法、License 校验、防刷逻辑；
- Node.js 产物中的敏感业务规则；
- 配合构建插件（Vite / Rollup / Webpack）在打包时自动虚拟化选中函数。

它不是加密工具，只是把语义编译成字节码，让静态分析工具更难直接读懂原始逻辑。

## 快速开始

### 使用 CLI

```bash
pnpm install byteveil
byteveil build src.js -o protected.js
```

### 使用编程式 API

```ts
import { obfuscate } from "byteveil";

const source = `
// @virtualize
function checksum(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}
`;

const { code } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  fallback: "native",
  seed: 2026,
});

console.log(code); // 可运行的受保护源码
```

在函数前加 `// @virtualize`，编译器只会虚拟化带注释的函数：

```js
// @virtualize
function checksum(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}
```

没有 `// @virtualize` 时，所有可编译的顶层函数都会成为候选；无法编译的候选默认导致构建失败，也可用 `fallback: "native"` 保留原生实现。构建插件默认不处理没有标注的文件，需要用 `include` 或文件级 `/* @virtualize-file */` 标注选中文件。

### 2. 构建（CLI）

```bash
byteveil build src.js -o protected.js
```

默认输出 `module` 格式，产物会插入：

```js
import { createRuntime } from "byteveil/runtime";
```

交给 Vite、Rollup、Webpack 等打包器解析即可。若希望产物不包含 `import`，使用 `--format iife`（需自行提供全局的 `createRuntime`）。

### 3. 构建（编程式 API）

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

console.log(code); // 完整可运行的源码
```

`code` 是完整可运行的源码；`diagnostics` 是诊断列表。

## 包

| 包                | npm 名             | 用途                               |
| ----------------- | ------------------ | ---------------------------------- |
| `packages/core`   | `@byteveil/core`   | 编译器流水线与公共 API             |
| `packages/cli`    | `byteveil`         | `byteveil` 命令行与公共 API 再导出 |
| `packages/plugin` | `@byteveil/plugin` | Vite / Rollup / Webpack 构建插件   |

更多用法：

- [快速开始](./docs/guide/getting-started.md)
- [命令行（CLI）](./docs/guide/cli.md)
- [编程式 API](./docs/guide/api.md)
- [构建插件](./docs/guide/plugin.md)
- [语法支持矩阵](./docs/guide/supported-syntax.md)
- [架构设计](./DESIGN.md)

## 开发脚本

| 脚本                     | 说明                         |
| ------------------------ | ---------------------------- |
| `pnpm install`           | 安装依赖                     |
| `pnpm run build`         | 拓扑顺序构建所有包           |
| `pnpm run typecheck`     | 类型检查（不产出）           |
| `pnpm run lint`          | ESLint                       |
| `pnpm run lint:fix`      | ESLint 自动修复              |
| `pnpm run format`        | Prettier 写入                |
| `pnpm run format:check`  | Prettier 校验（CI）          |
| `pnpm run test`          | Vitest（单元 + 集成 + 差分） |
| `pnpm run test:coverage` | Vitest + V8 覆盖率           |
| `pnpm run release`       | 构建并通过 Changesets 发布   |

CI 只在 Node 26 上执行 `format → lint → typecheck → test → build`（测试用例使用
`using` / `await using`）。

## 关于 test262 子模块（可选）

仓库将 Test262 作为**只读 git submodule** 放在 `test262/`，仅用于 CI 的语法层差分诊断，**不是日常开发必需**。

### 不拉子模块

若你不需要跑 Test262 差分测试，可以只拉主仓库，并在根目录创建一个空的占位目录让差分测试不报错：

```bash
git clone https://github.com/axetroy/Byteveil.git   # 不加 --recurse-submodules
cd Byteveil
mkdir -p test262           # 空目录占位
echo "*" > test262/.gitignore
```

此时 Vitest 差分测试正常运行；只跳过 `tests/test262/runner.mjs`（CI 的 `test262` job 会按需 `--init` 子模块，不影响主流水线）。

## 许可

MIT — 见 [LICENSE](./LICENSE)。

---
