---
"@byteveil/core": patch
"byteveil": patch
---

修复 `for` 循环回边融合中属性上界比较的操作数读取顺序错误

- 当循环条件形如 `i > box.limit`、`i >= box.limit`、`i === box.limit` 等时，融合后的 `INC_CMP_*_LOCAL_PROP` 指令按 `[slot][对象槽][键下标]` 正确读取操作数，不再误把槽位当常量下标或抛出 TDZ `ReferenceError`。
- 补充融合指令、`yield*` 委托状态机、特性处理器与运行时边界的单元测试，覆盖率门禁提升至 85%。
