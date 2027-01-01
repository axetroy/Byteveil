---
"byteveil": patch
"@byteveil/core": patch
---

AOT 循环计划支持 for-of / 迭代器解构循环

- 新增 `LOOP_PLAN` kind 9 / 10，将「数组 for-of 快路径」与「迭代器慢路径」中的简单数组解构循环（每轮取值 + `const/let [a, b, ...]` 解构 + 循环体）融合为单条计划，循环体支持简单条件分支。
- 解构运行时保持迭代器协议、内层与外层 `IteratorClose` 的 throw / 正常完成顺序、`next()` / `done` / `value` 读取错误、TDZ 与 `const` 写保护等语义；复杂模式（默认值、rest、嵌套、非声明目标、捕获刷新）继续走展开路径。
- 修复加载期预解码在短跳升格为长跳后仍保留旧紧凑 opcode 映射的问题，避免预解码后的模块无法重新序列化。
- `for-of-destructure` 基准场景独立进程 A/B 中位数约提升 28%，其余场景无稳定回退。
