---
"byteveil": patch
"@byteveil/core": patch
---

加速 arguments 对象创建

- 非严格无映射分支改为直接使用宿主 arguments exotic 对象，移除逐项 `defineProperty` 构造普通对象的慢路径，保留索引、`length`、迭代器与 `callee` 语义
- 构造改用模块加载时缓存的 `Reflect.apply`，不依赖 `Array.prototype.slice` 或迭代器，用户改写原型时仍保持正确行为
- `arguments-obj` 基准 VM 耗时约 `9.0ms → 3.3ms`（约 −63%），slowdown 约 `145x → 53x`
