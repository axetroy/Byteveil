---
"@byteveil/core": patch
"byteveil": patch
---

修复导出函数在虚拟化产物中丢失原生命名的问题。

匿名函数 / 类赋值给未解析引用（宿主全局与模块体导出的桥接绑定）时，此前漏做 NamedEvaluation，导致 `export function f` 等导出函数的 `name` 变成空串。现在这类赋值与已绑定标识符走同一条命名求值路径，导出函数的 `name` 与原生模块一致。
