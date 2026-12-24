---
"byteveil": patch
"@byteveil/core": patch
---

修正寄存器式 VM 的剩余 Test262 行为：

- await 与 AsyncFromSyncIterator 包装改用原生 await，避免额外的 Promise constructor / species 查找并修正微任务 tick 数；支持 `Symbol.asyncIterator` 异步迭代器的 `for await...of` 时序。
- 允许 `Function` 的子类通过 `newTarget` 构造函数实例（如 `class Fn extends Function {}`）；仅继承自 `Function` 的 VM 类 `newTarget` 可走该路径，直接 `new Function(...)` 与普通调用仍按动态代码守卫拒绝。
