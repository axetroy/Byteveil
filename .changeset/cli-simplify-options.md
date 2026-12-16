---
"byteveil": minor
---

简化 CLI 使用方式（不兼容变更：移除 `--aggregate`、`--host-bindings` 和 `list` / `inspect` 的 `--source-type`）

- `byteveil build` 默认按模块聚合，同一文件的多个目标共用一份运行时与字节码容器
- 宿主绑定固定使用 `bridge` 活桥接，不再通过 CLI 暴露 `off` / `error` 模式
- `byteveil list` 与 `byteveil inspect` 自动识别 ES 模块与脚本源码，无需手动指定解析模式
- `--format` 只接受 `module` 或 `iife`，拼写错误会直接报错而不是静默回退
