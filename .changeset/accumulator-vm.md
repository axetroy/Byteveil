---
"byteveil": patch
"@byteveil/core": patch
---

引入累加器（Accumulator）+ 栈混合架构，提升热路径执行性能

- 运行时新增 `let acc = 0;` 作为 JS 局部累加器，V8 可将其寄存器化，避免反复访问帧环境数组
- 新增 16 条单操作数累加器指令（LOAD_CONST_TO_ACC / LOAD_LOCAL_TO_ACC / STORE_ACC_TO_LOCAL / ADD/SUB/MUL/DIV/MOD_TO_ACC_{CONST,LOCAL} / PUSH_ACC / POP_TO_ACC / RETURN_ACC），减少栈 push/pop 次数，避开多索引动态访问优化壁垒
- 编译器对 `store-const-local`、`accum-local`、`accum-const-local`（算术运算符）发射累加器序列；位运算保留原有融合指令不变
- 算术求和场景（如 `s += i` 的循环）VM 执行耗时降低约 8–10%，Test262 全量用例无回退
