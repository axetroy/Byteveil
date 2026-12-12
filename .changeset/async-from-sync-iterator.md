---
"@byteveil/core": patch
"byteveil": patch
---

`for await...of` 遇到只有 `Symbol.iterator` 的对象时，改为按规范包装 AsyncFromSyncIterator：
`next()` 返回 Promise，并在包装层解包 `IteratorResult.value`，使 constructor 读取与微任务节拍与原生一致。
