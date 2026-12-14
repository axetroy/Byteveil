---
"@byteveil/core": minor
"byteveil": minor
"@byteveil/plugin": minor
---

破坏性变更：运行时不再树摇 / 按需裁剪，只提供完整的运行时。

此前编译器按产物用到的 Opcode 推断「可选特性集合」，插件再据此从
`runtime/core` 与各 `runtime/features/*` 模块组合出一个定制入口。这套契约要由
编译器、插件、CLI 和文档共同维护，漏登记一项新语法就会让产物在用户机器上因
invalid opcode 失败。现在运行时启动时一次性装配全部特性，产物只需一个入口。

移除的 API 与入口：

- `@byteveil/core/runtime/core`、`byteveil/runtime/core`
  （`createCoreRuntime`）、`byteveil/runtime/features/*`。
- `features.ts` 及其导出的 `RuntimeFeatureSet`、`RuntimeFeatureKey`、
  `RuntimeFeatureDef`、`RUNTIME_FEATURES`、`collectRuntimeFeatures`、
  `emptyRuntimeFeatures`。
- 指令表的 `OptionalFeature`、`OpcodeOwner`、`FEATURE_OWNERS`、`opcodeOwner()`、
  `featureOpcodes()`；`CreateRuntimeOptions.features`。
- `obfuscate()` 返回值中的 `runtimeFeatures` 字段。

`obfuscate()` 与构建插件统一引用 `byteveil/runtime`；需要自定义运行时模块时
仍可用 `runtimeSpecifier`。代价是产物体积不再享受特性裁剪带来的约 11% 缩减，
换来的是「产物一定能跑」的单一契约：不再有按特性组合出的入口漂移。
