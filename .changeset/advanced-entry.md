---
"byteveil": minor
"@byteveil/core": minor
---

破坏性变更：主入口收窄，实现构件移到 `@byteveil/core/advanced`

主入口只保留稳定 API：`obfuscate`、`compile`、`createRuntime`、诊断、字节码容器与反汇编、产物拼装、宿主绑定标记。

- 移到 `@byteveil/core/advanced`：`IRBuilder`、`BytecodeBuilder`、`IR` 节点类型、`compileIR`、`verifyFunctionIR`、`fuseConstantBinary`、`relocateFunctionGroups`、`createOpcodeMap`、`permuteConstantPool`、`collectUsedOpcodes`、`applyEdits`、`ScopeAnalyzer` 与绑定类型、`execute` / `executeFunction` / `createExecutor` / `makeVMFunction`、AST 断言与 `as*` 辅助、`resolveDirective`、`checkEligibility`
- 迁移：把这些名字的导入改成 `from "@byteveil/core/advanced"`（`byteveil` 主包不再导出）
- 移除 `version` 常量（值停在 `0.1.0`）；`byteveil --version` 改读包自己的 `package.json`
