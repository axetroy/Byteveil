---
"byteveil": minor
"@byteveil/core": minor
---

新增指令融合：`push-const k; store-local a` → `STORE_CONST_LOCAL a k`

- 将局部变量常量赋值（`x = 1`、`x = 5`）的 PUSH_CONST + STORE_LOCAL 两条指令融合为一条 STORE_CONST_LOCAL（opcode 256）
- 每处节省 2 字节与 1 次指令分发，提升 VM 运行时性能

新增指令融合：`get-property-const k; store-local a` → `GET_PROPERTY_CONST_LOCAL a k`

- 将对象常量键属性读取 + 写入局部变量（`x = obj.prop`）的 GET_PROPERTY_CONST + STORE_LOCAL 两条指令融合为一条 GET_PROPERTY_CONST_LOCAL（opcode 257）
- 每处节省 3 字节与 1 次指令分发

新增指令融合：`load-local obj; get-property-const k; store-local a` → `GET_PROPERTY_LOCAL_CONST_STORE a obj k`

- 将局部对象的常量键属性读取 + 写入局部变量（`x = obj.prop` 的局部接收者形状）的 LOAD_LOCAL + GET_PROPERTY_CONST + STORE_LOCAL 三条指令融合为一条 GET_PROPERTY_LOCAL_CONST_STORE（opcode 258）
- 每处节省 4 字节与 2 次指令分发

- 字节码格式版本提升至 14（新增逻辑 opcode 256-258），旧版本产物不再被新解码器接受
- 修复常量池扰动未回填混合布局指令中常量索引的问题
