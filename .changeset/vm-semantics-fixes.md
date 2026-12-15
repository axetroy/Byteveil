---
"@byteveil/core": patch
---

修复 VM 中几处与原生语义不一致的行为：

- `AsyncFromSyncIterator`（`for await` 遇到同步可迭代对象）先同步读取 `done`（按 ToBoolean）再读取 `value`；`return` / `throw` 在调用时取方法，缺少 `throw` 时先关闭同步迭代器。
- `using` 的 `dispose` 方法以完整句柄调用，私有字段与 `super` 可用。
- 非严格函数在字节码 `CALL` 与入口调用时补齐 `this` 绑定（原始值装箱、null/undefined 换全局对象）；严格函数显式传入 `globalThis` 不再被改写成 `undefined`。
- 对原始值属性赋值的严格模式按规范抛 `TypeError`，非严格模式静默忽略。
- 数组展开追加元素改用 `CreateDataProperty`，不再触发 `Array.prototype` 上的索引 setter。
