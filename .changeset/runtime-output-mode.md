---
"byteveil": minor
"@byteveil/core": minor
"@byteveil/plugin": minor
---

破坏性变更：运行时输出改用单个 `runtime` 选项

`emitRuntimeImport`、`inlineRuntime`、`runtimeSource`、`runtimeSpecifier` 四个字段组合出多种状态，非法组合只能在运行期报错。现在合并成一处判别联合：

- `runtime: { mode: "none" }`（默认）：不写入运行时，使用方自行提供 `createRuntime`
- `runtime: { mode: "import", specifier? }`：产物头部写入 `import`，仅 `format: "module"` 可用
- `runtime: { mode: "inline", source }`：前置打包好的运行时，产物自包含

迁移：`emitRuntimeImport: true` → `runtime: { mode: "import" }`；`inlineRuntime: true, runtimeSource: xs` → `runtime: { mode: "inline", source: xs }`。

`runtime.source` 必须是可以直接前置的脚本（不能带 `export`）：以前按行剥离 `export` 语句，遇到字符串或注释里的同形内容会误伤，现在直接报错并提示用 `format: "iife"` 打包。

插件配置新增显式的 `runtimeSpecifier`（原先经 `ObfuscateOptions` 透传），插件固定以 `import` 方式写入运行时。
