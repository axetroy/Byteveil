---
"@byteveil/core": patch
"byteveil": patch
---

refactor(core): yield* 委托状态机拆为独立 delegation 特性

委托状态机从解释器根目录迁入 features/delegation/，作为自包含的
RuntimeFeature：op 74 由特性 handler 处理，恢复钩子经 resumeSites 查表调用，
通过统一的 ctx.suspend / ctx.resumeState 挂起协议与核心交互。核心解释器
不再认识 yield* 的续点与委托槽位。
