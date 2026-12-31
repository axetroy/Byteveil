---
"byteveil": patch
"@byteveil/core": patch
---

AOT 循环体程序计划、字符串累加特化与方法调用融合

- 新增 `LOOP_PLAN` 程序计划（kind 7）：把直线型循环体（算术 / 位运算 / 幂 / 字符串拼接 / 数组展开 / 多语句累加）与计数循环头、回边（`inc-cmp-*`、`inc-local`、纯程序步进、`do…while`、`<=` / 递减 / 常量上界 / 属性上界）合并成一条计划指令，运行时一次分发内按原顺序执行 mini 程序，覆盖平坦帧与 Cell 帧并保留 valueOf / 抛错 / BigInt / TDZ / const / 迭代器篡改语义。
- 字符串常量累加 `s += "x"` 在 `s` 为字符串、索引与上界为安全整数时走 `repeat` 快路径，超长或类型不符回退通用路径。
- 新增 `DUP_GET_PROPERTY_CONST` 与 `CALL_METHOD_CONST` 超级指令，分别融合 `dup; get-property-const` 与零实参方法调用 `dup; get-property-const; call 0`。
- 线性递归（单调用点）自递归内联允许沿克隆体继续展开；槽位复用不再把带 `mark-tdz` / `mark-const` 等状态标志的临时槽与其他临时槽共槽，避免 const / TDZ 状态串扰。
- 新增指令追加在末尾，不改变既有编号与解码兼容性。
