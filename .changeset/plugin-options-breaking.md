---
"@byteveil/plugin": major
---

重构构建插件配置 `ByteveilPluginOptions`，剔除在构建场景下不生效的编程式选项，并合并运行时相关字段：

- 剔除 `format` / `sourceType` / `ecmaVersion` / `functionName` / `selection` / `aggregate` / `moduleBody` / `runtimeMode` / `runtimeSpecifier`：这些字段在插件内部固定或不适用，保留在类型中只会造成误导。
- 新增 `runtime`：合并原 `runtimeMode` + `runtimeSpecifier`，值为 `{ mode: "import", specifier? }` 或 `{ mode: "inline", source }`，与 `@byteveil/core` 的 `RuntimeOutput` 保持一致。
- 新增 `cache` / `maxCacheSize`：控制 transform 结果缓存的开关与上限。
- 新增 `onDiagnostic`：接收所有编译诊断（含 info），未配置时保持原有行为（warning 透传给打包器）。

这是一个破坏性变更，直接传入已剔除的字段会导致类型错误。
