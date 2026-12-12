---
"@byteveil/core": patch
"byteveil": patch
---

修公共实例字段初始化的语义：字段声明改用 `CreateDataPropertyOrThrow`（DefineField）定义自有属性，不再走 `[[Set]]`。父类原型上的同名 setter 不会被触发，`__proto__` 字段也建成普通自有属性而不再改写实例原型。
