# @byteveil/core

[English](./README.md) | 中文

Byteveil 的核心编译器流水线与公共 API：Parser 适配器 → 作用域 / 绑定 / 资格分析 → 中间表示（IR）→ 字节码 → 产物，以及与 VM Runtime 的执行桥接。

> 编译器与运行时已解耦：运行时只执行 `Uint8Array` 字节码，不内嵌、不参与编译；产物通过 `createRuntime` 引用运行时。

## 用途

- **程序化构建**：在 Node 脚本中调用 `obfuscate()` 把受限的 JS 函数编译为字节码产物。
- **函数发现**：`findVirtualizationCandidates()` 扫描源码，找出可虚拟化的函数候选。
- **资格分析**：在编译期判断目标语法是否受 VM 支持，不支持的语法会拒绝或回退到原生。
- **字节码产物**：输出自包含的 `.js` 文件，嵌入固定或按需裁剪的 VM Runtime。

## 安装

```bash
pnpm add -D @byteveil/core
# 或
npm install -D @byteveil/core
```

## 基本用法

```ts
import { obfuscate, findVirtualizationCandidates } from "@byteveil/core";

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

// 1. 找出可虚拟化的函数候选
const candidates = findVirtualizationCandidates(source, {
  sourceType: "module",
});
console.log(candidates.map((c) => c.name));

// 2. 编译为字节码产物
const { code, diagnostics, runtimeFeatures } = obfuscate(source, {
  format: "module",
  emitRuntimeImport: true,
  fallback: "native",
  seed: 2026,
});

console.log(code); // 完整可运行的源码
console.log(diagnostics); // 诊断列表
console.log(runtimeFeatures); // 产物实际需要的可选运行时特性
```

## 支持语法

按 ECMAScript 版本的支持矩阵见
[语法支持矩阵](../../docs/guide/supported-syntax.md)。

## 更多

- [根 README](../../README.zh.md)：快速开始与 CLI 用法
- [架构设计](../../DESIGN.md)：编译器流水线、IR、VM Runtime 全貌
