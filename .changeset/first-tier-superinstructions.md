---
"@byteveil/core": patch
"byteveil": patch
---

优化第一档：迭代步分支融合、跳转表消费栈顶、移除死算术累加指令

- 新增 for-of 迭代步 + 分支融合指令 `ITERATOR_NEXT_BRANCH` (355)、`ITERATOR_NEXT_UNCHECKED_BRANCH` (356)、`ITERATOR_NEXT_FAST_BRANCH` (357)、`ITERATOR_NEXT_SLOW_BRANCH` (358)：一次分发完成「取下一步 + done 判断 + 跳转」，迭代未结束时压入 value 并跳到循环体，结束时压入 undefined 占位并落空。取代并移除 `ITERATOR_NEXT` (126)、`ITERATOR_NEXT_UNCHECKED` (341)、`ITERATOR_NEXT_FAST` (343)、`ITERATOR_NEXT_SLOW` (344) 及其 IR 指令与运行时处理器。
- `SWITCH_INT_TABLE` (348) 改为直接弹出操作数栈顶的判别值（布局 `slot,const` → `const`），不再占用临时槽；同步移除 IR 的 `discriminant` 绑定与相关槽位/重定位逻辑。
- 移除 10 个编译器不再发射的算术累加指令 `ADD_ACCUMULATE_LOCAL` (157) 至 `MOD_CONST_ACCUMULATE_LOCAL` (166) 及其解释器内联实现。
- 已移除的 opcode 编号保留为 `LAYOUT_INVALID` 占位；新增 `LAYOUT_SLOT_TARGET` 布局表示「一个槽位 + 绝对跳转目标」。

基准（`benchmarks/bench-suite.mjs`）：全部场景无回退，array-iteration / for-of-destructure / switch-dispatch 场景 VM 执行耗时明显下降。
