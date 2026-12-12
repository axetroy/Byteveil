---
"@byteveil/core": patch
"byteveil": patch
---

refactor(core): 运行时特性改为自包含模块，恢复逻辑按 site 查表分派

每个可选特性（classes / iterators / methods）现在是一个 RuntimeFeature：
opcode 处理器与可选的挂起恢复钩子同处一个目录，核心解释器只按表分派，
不再认识具体特性的恢复语义。私有成员实现（private.ts / class.ts）迁入
classes/，AsyncFromSyncIterator 迁入 iterators/，ASYNC_FROM_SYNC 处理器
归位到 iterators 特性。旧的子路径导出保持兼容门面。
