---
"byteveil": patch
"@byteveil/core": patch
---

AOT 循环计划扩展：对象字段数组计数循环与 for-of 表达式体

- 新增 IR 条件 / 回边指令 `cmp-local-prop-chain-const`、`inc-cmp-local-prop-chain-const`，把 `i < o.arr.length` 的两级属性链条件与回边各压成单条；`LOOP_PLAN` 程序计划上界新增 `prop-chain` 来源（`base[firstKey][secondKey]`），`i < o.arr.length` / `s += o.arr[i]` 计数循环整段进入循环计划
- 新增 for-of 表达式体程序计划（kind 13–15：数组快路径 / 迭代器慢路径 / 快迭代器分支）：`for (const x of arr) s += x * x`、`s += x + 1`、`s -= x` 等纯表达式循环体由 mini 程序一次分发执行，保留 `s += x` 既有累加特化计划、闭包与 IteratorClose 语义
- 循环计划执行器读取上界时先快照索引再读属性链，getter 改写循环变量的语义与原生一致；新增 `loop-plan-object-field.test.ts` 差分回归测试
