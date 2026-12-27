---
"byteveil": patch
"@byteveil/core": patch
---

读取内建 Symbol well-known 符号专化为单条指令

- `load-global "Symbol"` 紧跟常量键属性读取（如 `Symbol.dispose`、`Symbol.iterator`）在 optimizer 融合为 `load-well-known-symbol`
- 运行时新增 `LOAD_WELL_KNOWN_SYMBOL`：默认全局环境下直接返回内建 Symbol 的不可变 well-known 属性；全局 Symbol 被改写、自定义全局对象、词法遮蔽或 `nameToFunc` 占用时回退完整全局查找与属性读取语义
- `using` 资源释放的 `[Symbol.dispose]` 查找由全局查找 + 属性读取缩减为单条指令；差分测试覆盖改写、自定义全局与遮蔽场景
