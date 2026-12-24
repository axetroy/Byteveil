---
"byteveil": patch
"@byteveil/core": patch
---

引入超级指令（Super-instructions / Macro-opcodes），进一步减少指令分发开销

- 编译器端窥孔优化：将高频指令序列合并为单条超级指令，省去中间状态保存与额外的 `switch` 分发
- 新增 11 条超级指令（279-289）：`LOAD_CONST_TO_ACC_AND_STORE`、`*_LOCAL_TO_ACC_AND_STORE`、`*_CONST_TO_ACC_AND_STORE` 等，分别对应 `store-const-local`、`accum-local`、`accum-const-local` 的固定序列
- 字节长度与原序列一致，不增加产物体积（arithmetic-sum 输出从 252 降至 244 字节）
- 算术求和场景 VM 执行耗时降低约 20-30%，Test262 全量用例无语义回退
