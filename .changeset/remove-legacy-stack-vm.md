---
"byteveil": minor
"@byteveil/core": minor
---

不兼容变更：移除旧栈式 VM 相关代码与文档，并按当前寄存器 VM 重新组织代码。

- 删除旧栈式 `bytecode/` 后端（指令集、编译器、容器、编解码、反汇编、变换）与旧 `runtime/frame.ts`；共享的 LZSS 压缩与 base64 编解码迁入 `packages/core/src/vm/`。
- `packages/core/src/regvm/` 重命名为 `packages/core/src/vm/`；移除 `compileLegacy` 与旧栈式 `BytecodeModule` 编译路径，`compile` / `compileFunctionNode(s)` 统一返回寄存器模块（`RegModule`）。
- 公共导出改为寄存器 VM API：`ROP`、`ROPCODE_COUNT`、`BIN_KIND`、`REG_BINARY_VERSION`、`encodeRegModuleBinary` / `decodeRegModuleBinary`、`serializeRegModule` / `decodeRegModule`、`validateRegModule`、`disassembleRegModule` 等；旧 `OP`、`BytecodeModule`、`BytecodeBuilder`、`serialize`、`decode`、`disassemble`、`compileLegacy` 等导出移除，进阶构建 API 归入 `@byteveil/core/advanced`。
- `obfuscate({ bytecode })` 只接受 v18 寄存器容器（`BVRG`）；`makeVMFunction` 的外部函数引用改用 `__byteveilFnRef` 标记，移除旧句柄兼容及 `Cell` / `EnvironmentRecord` 类型导出。
- 删除旧栈式专用测试与过时迁移文档（`docs/register-vm.md`、`docs/register-vm-remaining.md`），并更新架构、术语、API、CLI 与 Playground 文档。
