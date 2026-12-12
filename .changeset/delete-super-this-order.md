---
"@byteveil/core": patch
"byteveil": patch
---

修复 `delete super[expr]` 在 this 未初始化时的求值顺序

派生构造器里 `super()` 之前执行 `delete super[expr]` 时，规范要求先取 this
绑定并抛 `ReferenceError`，不再求值键表达式。此前先求值键表达式，会触发本应
被跳过的副作用（例如 `super()` 调用）。
