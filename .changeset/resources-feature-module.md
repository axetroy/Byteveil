---
"@byteveil/core": patch
"byteveil": patch
---

refactor(core): using / await using 拆为独立 resources 特性

USING(70)、DISPOSE(71)、CHECK_DISPOSE_ERROR(102) 三个处理器与异步释放的
恢复钩子迁入 features/resources/，核心解释器不再内联 DISPOSE 分支。
yield* 与 using 属于语言控制流，由 createCoreRuntime 默认注入；折叠释放
异常的逻辑收敛到 helpers.ts 单一实现。
