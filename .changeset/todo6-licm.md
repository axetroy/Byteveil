---
"byteveil": patch
"@byteveil/core": patch
---

保守循环不变量外提

- 将循环内已初始化且未改写槽位的 `nullish-select`、`typeof` / 逻辑非与严格相等纯表达式提升到前置块
- 不提升属性读取、全局读取、可能触发 ToPrimitive 的运算与可能抛错的指令，保持异常与副作用顺序
