---
"@byteveil/core": patch
"byteveil": patch
---

fix(core): 简单成员赋值的属性键转换推迟到 PutValue

`base[expr] = value` 此前在求值 LHS 时就做 base 空值检查与 ToPropertyKey，
导致 `base = null` 或键对象 `toString` 抛错时，RHS 尚未求值就报错，与规范
（AssignmentExpression → PutValue 才执行 ToObject / ToPropertyKey）不符。
简单赋值改为只求值键表达式并保留原始值，由 set-property 在 RHS 求值后
完成转换；复合赋值 / 逻辑赋值 / 更新表达式仍复用 prepare-ref-key。
