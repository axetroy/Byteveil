---
"@byteveil/core": minor
---

perf(core): `for-of` 在循环入口一次性判定快/慢迭代器并编译两条专用路径

`ITERATOR_OPEN` 之后新增 `ITERATOR_IS_FAST`，把循环体编译成 `ITERATOR_NEXT_FAST`（直接按下标取值，不读 next 槽）与 `ITERATOR_NEXT_SLOW`（直接调用缓存的 next）两份，逐轮不再执行 `isFastIterator` 检查；内建数组快速迭代器改用固定隐藏类分配。字节码格式版本升至 26。
