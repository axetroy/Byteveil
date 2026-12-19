---
"byteveil": minor
"@byteveil/core": minor
---

新增指令融合：`push-const k; store-local a` → `STORE_CONST_LOCAL a k`

- 将局部变量常量初始化 / 赋值（`let x = 1`、`x = 5`）的 PUSH_CONST + STORE_LOCAL 两条指令融合为一条 STORE_CONST_LOCAL
- 每处节省 2 字节与 1 次指令分发，提升 VM 运行时性能
- 字节码格式版本提升至 14（新增逻辑 opcode 256），旧版本产物不再被新解码器接受
