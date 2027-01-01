---
"byteveil": patch
"@byteveil/core": patch
---

AOT 解构循环计划覆盖迭代器快路径

- 新增 `LOOP_PLAN` kind 11，将 for-of 迭代器快路径（内部快速数组迭代器分支）的简单数组解构循环也融合为单条计划，覆盖检查守卫失败但迭代器仍为内部快速迭代器的边界路径。
- 保持数组式下标读取、迭代结果占位、解构协议与外层 `IteratorClose` 语义，复杂模式继续走展开路径。
