---
"byteveil": patch
"@byteveil/core": patch
---

新增两个超级指令，削减热循环与递归调用的指令分发次数。

- 将 `s += i * 常量` 的「读两槽 + 乘常量 + 加 + 写回」融合为 `ADD_ACCUMULATE_MUL_CONST_LOCAL`，`arrow-fn` 场景每轮循环从 4 条指令降为 1 条。
- 将 `f(n - 1)` 这类入口函数单参数自递归调用融合为 `CALL_SELF_LOCAL_SUB_CONST`，`fib` / 深递归场景每次调用少两次分发。
- 语义与展开形态一致：保留 TDZ、const / 命名函数表达式写保护检查与运算求值顺序。
