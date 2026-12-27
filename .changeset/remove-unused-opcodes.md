---
"@byteveil/core": patch
"byteveil": patch
---

精简字节码指令集：移除编译器不再发射的 17 个 opcode

- 移除 `NOP` (0)：编译器从不发射，无实际用途
- 移除累加器 (Acc) 指令系列 (263–278)：`LOAD_CONST_TO_ACC`、`LOAD_LOCAL_TO_ACC`、`STORE_ACC_TO_LOCAL`、`ADD_TO_ACC_*`、`MUL_TO_ACC_*`、`DIV_TO_ACC_*`、`MOD_TO_ACC_*`、`PUSH_ACC`、`POP_TO_ACC`、`RETURN_ACC`。编译器已改用 `*LocalToAccAndStore` / `*ConstToAccAndStore` 超级指令，这些基础指令为死代码。

已移除的 opcode 编号保留为 `LAYOUT_INVALID` 占位符，避免牵连后续 opcode 编号。对用户不可见，无破坏性变更。
