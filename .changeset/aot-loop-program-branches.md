---
"byteveil": patch
"@byteveil/core": patch
---

AOT 循环程序计划支持简单条件分支

- 程序计划（`LOOP_PLAN` kind 7）的循环体融合从单块扩展到无环 CFG，支持循环体内 `if` / `if-else` / `else-if` / `continue` / 嵌套分支与 `while` 体，新增 `jump`、`branch-if-false`、`branch-cmp`、`branch-cmp-const` 等 mini 指令，保持计数循环步进与外层条件重查语义。
- 新增 `get-property-dynamic`、`get-property-const`、`get-property-local-const`、`accum-index-local` mini 指令，使带数组索引读取与累加的简单分支循环也能融合，并保留 getter / valueOf / 抛错 / TDZ / const / BigInt 行为。
- 新增分支/属性 mini 指令独立成执行器分支，既有程序计划的热路径保持原布局。
