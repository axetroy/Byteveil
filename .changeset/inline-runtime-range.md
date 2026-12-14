---
"@byteveil/core": minor
---

新增 `inlineRuntimeRange(code)`：定位产物里内嵌运行时段（含 `__bv_createRuntime`
包装），未内嵌时返回 `null`。

配套导出 `INLINE_RUNTIME_OPEN` / `INLINE_RUNTIME_CLOSE` 两个边界常量，`obfuscate()`
拼装内嵌前缀时也改用它们——产者与消费者共用一份形状，压缩后的运行时只剩那两处
固定换行可锚定，各自写一份正则必然漂。

用途是展示层：文档站 Playground 现在把这段约 87 KB 的机器代码折叠成一段占位说明，
只显示虚拟化后的业务代码（复制 / 下载仍取完整产物）。
