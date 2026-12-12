---
"@byteveil/core": patch
"byteveil": patch
---

修复 `super[计算键] = 值` 的属性键转换时机

`super[expr] = value` 此前在求值右值之前就把键转成 property key，且基对象为
`null` 的检查也提前到了右值之前。现在按规范顺序执行：先求值键表达式，再求值
右值，最后由 PutValue 做 base 空值检查与 ToPropertyKey。复合赋值路径不变，
键仍复用已转换的结果。
