---
"@byteveil/core": patch
"byteveil": patch
---

test(core): 固化运行时模块边界契约

新增架构测试：核心解释器不得 import 特性实现细节；每个可选特性的 handler
键与编译侧 opcode 契约必须一致；yield* / using 作为控制流特性由核心运行时
默认提供。顺带补齐 CHECK_CONSTRUCTOR 与 SUPER_CHECK_THIS 两个 opcode 在
特性契约中的遗漏（此前检测会漏判这两条语法）。
