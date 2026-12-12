---
"@byteveil/core": patch
"byteveil": patch
---

修复全局 `var` 声明被原型链同名属性拦截的问题

全局 var 绑定此前用 `in` 判断属性是否存在，`Object.prototype` 上继承来的
`__proto__`、`toString` 等名字会被误判为已存在，导致不创建自有属性。现在按
规范用自有属性判断（`HasOwnProperty`），`var __proto__ = 2` 等声明会正常
创建全局数据属性。
