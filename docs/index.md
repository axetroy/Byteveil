---
layout: home

hero:
  name: Byteveil
  text: JavaScript 字节码虚拟化引擎
  tagline: 把受限的 JS 函数编译为自定义字节码，在自包含的栈式 VM 中运行，提高静态分析成本。
  image:
    src: /logo.svg
    alt: Byteveil
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/getting-started
    - theme: alt
      text: 在线 Playground
      link: /playground
    - theme: alt
      text: GitHub
      link: https://github.com/axetroy/Byteveil

features:
  - title: 字节码虚拟化
    details: 受限函数 → 作用域分析 → 栈式 IR → 字节码，在运行时解释执行，而不只是标识符重命名。
    icon: ⚙️
    link: /guide/architecture
  - title: 自包含产物
    details: 产物只引用运行时入口，虚拟化逻辑与字节码一起交付，支持模块与 IIFE 两种格式。
    icon: 📦
    link: /guide/getting-started
  - title: 语义优先
    details: 无法证明安全的语法会被拒绝或回退原生；差分测试对比原生与 VM 的返回值、异常和副作用。
    icon: 🛡️
    link: /guide/supported-syntax
  - title: 可复现混淆
    details: 种子化 Opcode 随机化、常量池扰动与指令融合，同一 seed 构建结果稳定。
    icon: 🎲
    link: /guide/cli
  - title: 构建集成
    details: 提供 Vite / Rollup / Webpack 插件，在构建阶段自动虚拟化并注入完整的 byteveil/runtime。
    icon: 🔌
    link: /guide/plugin
  - title: 可观测
    details: 提供反汇编、诊断与 usedOpcodes 统计，开发期可核对指令序列与语义。
    icon: 🔍
    link: /guide/cli
---

## 代码对比

左侧是普通 JS 源码，右侧是 Byteveil 虚拟化后的产物——函数体被替换为 VM 指令调用，逻辑隐藏在字节码中。

### 原始源码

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

### VM 产物

```js
var __byteveil = createRuntime("QlZC...", __bv_opts);
function checksum(input) {
  return __byteveil.call(0, [input], this);
}
```

## 编译管道

源码经过解析、分析、IR 转换与字节码生成，最终生成引用 VM 运行时入口的产物。

`Acorn 解析` ▶ `作用域/绑定分析` ▶ `中间表示 (IR)` ▶ `字节码序列化` ▶ `栈式 VM 运行时`

## 快速开始

```bash
# 安装
pnpm add -D byteveil

# 构建（CLI）
byteveil build src.js -o protected.js

# 编程式 API
import { obfuscate } from "byteveil";
const { code } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  seed: 2026,
});
```

## 构建生态

| 包                   | 说明                                                            |
| -------------------- | --------------------------------------------------------------- |
| **@byteveil/core**   | 编译器流水线、VM 运行时、公共 API。所有虚拟化逻辑的核心。       |
| **byteveil (CLI)**   | 命令行工具与公共 API 再导出，提供 `byteveil build` 可执行命令。 |
| **@byteveil/plugin** | Vite / Rollup / Webpack 构建插件，打包时自动虚拟化选中函数。    |
