---
"@byteveil/core": patch
"byteveil": patch
---

为 `labeled-break`、`for-in-keys` 与 `for-of-destructure` 增加循环 / 解构超级指令与块尾融合

- `for-in` 循环头合并为单条 `for-in-step` 指令，一次完成键快照扫描、`in` 检查与索引推进，并正确支持原始值字符串枚举。
- 数组解构新增 `iterator-init`、单步+声明初始化 `iterator-step-binding` 与结束检查 `iterator-close-if-not-done`，减少每元素与关闭路径分发。
- 二维索引循环比较与回边自增融合为带属性读取的超级指令，`labeled-break` 等嵌套循环每轮分发更少。
- 新指令处理器放在独立 loops 特性模块，保持核心解释器主循环体积不增长，避免影响其它字节码的优化性能。
