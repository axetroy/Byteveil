---
"@byteveil/core": patch
"byteveil": patch
---

修复产物中全局写入与 sloppy 函数 this 的 receiver 语义。

此前只修复了全局读取：产物以 `Object.create(globalThis)` 作为 VM 全局对象，写入与 `bindThis` 仍拿派生对象当 receiver。浏览器里 `location = ...` 等原生 setter 会抛 `Illegal invocation`，脚本模式下 sloppy 函数的 `this === globalThis` 也为假。现在读取、写入与 this 绑定统一使用真正的全局对象作 receiver，行为与原生一致。
