# byteveil

[English](./README.md) | 中文

Byteveil 的命令行工具与公共 API 再导出包。提供 `byteveil` 可执行命令，并把 `@byteveil/core` 的公共 API 再导出，方便在构建脚本或 Node.js 中直接调用。

## 安装

```bash
pnpm add -D byteveil
# 或
npm install -D byteveil
```

## 基本用法

### 命令行

```bash
# 列出可虚拟化的函数候选
byteveil list src.js

# 只打印候选名（用于脚本解析）
byteveil list src.js --quiet

# 构建产物（默认 module 格式，插入 byteveil/runtime import）
byteveil build src.js -o protected.js

# 不插入 import，产物为 IIFE（需自行提供全局 createRuntime）
byteveil build src.js -o protected.js --format iife
```

### 编程式 API

```ts
import { obfuscate } from "byteveil";

const { code } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  fallback: "native",
});
```

`byteveil` 包本身不包含编译逻辑，所有编译能力都再导出自 `@byteveil/core`。

## 更多

- [根 README](../../README.zh.md)：快速开始与构建脚本示例
- [@byteveil/core](../core/)：编译器核心与公共 API 细节
- [架构设计](../../DESIGN.md)：产物格式与 Runtime 裁剪
