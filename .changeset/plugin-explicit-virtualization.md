---
"@byteveil/plugin": minor
"@byteveil/core": patch
"byteveil": patch
---

构建插件移除 `selection` 与 `test` 选项，并新增文件级 `@virtualize-file` 整文件虚拟化

- **破坏性变更**：`@byteveil/plugin` 移除 `selection` 和 `test` 选项，只保留 `include` / `exclude` 选择文件；不再默认匹配所有 `.js` / `.mjs`，没有标注且未命中 `include` 的文件不处理
- 命中显式 `include` 的文件直接整文件虚拟化，不要求注释
- 新增文件级 `/* @virtualize-file */` 标注：默认候选 `.js` / `.mjs`（仍排除 `node_modules`）带该标注时整文件虚拟化
- 未命中文件时仍支持函数级 `/* @virtualize */`：只虚拟化被标注的函数，其余保持原生
- 修正 `@virtualize-file` 被函数级指令解析误认为 `@virtualize` 的问题
