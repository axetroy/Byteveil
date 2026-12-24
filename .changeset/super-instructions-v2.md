---
"byteveil": patch
"@byteveil/core": patch
---

追加更多超级指令，进一步减少指令分发开销

- 新增 8 条超级指令（290-297）：`RETURN_CONST`、`RETURN_LOCAL`、`LOAD_LOCAL_{ADD,SUB,MUL,DIV,MOD}_CONST`、`COPY_LOCAL_TO_ACC_AND_STORE`
- `RETURN_CONST`/`RETURN_LOCAL`：函数返回时，若前一条指令是 `PUSH_CONST` 或 `LOAD_LOCAL`，合并为单条超级指令，省一次分发
- `LOAD_LOCAL_*_CONST`：`LOAD_LOCAL slot` + `*_CONST k` 合并，用于 `x + 1` 等局部变量与常量的二元运算，结果直接压栈
- `COPY_LOCAL_TO_ACC_AND_STORE`：`LOAD_LOCAL a` + `STORE_LOCAL b` 合并，用于 `a = b` 赋值形态
- 窥孔优化在基本块边界重置，避免跨基本块误合并
- Test262 全量 17006 用例无语义回退
