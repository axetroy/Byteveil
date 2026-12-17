---
"@byteveil/core": patch
"byteveil": patch
---

修复产物中全局读写与 sloppy 函数 this 的 receiver 语义。

产物以 `Object.create(globalThis)` 作为 VM 全局对象：桥接绑定是它的自有属性，其它全局名沿原型链落到真正的全局对象。此前只修复了全局读取，写入与 sloppy 函数的 this 仍拿派生对象当 receiver。浏览器里 `location = ...` 等原生 setter 会抛 `Illegal invocation`；脚本模式下 sloppy 函数的 `this === globalThis` 也为假。现在读取、写入与 this 绑定统一按属性所有者选择 receiver：自有属性用 globals 本身（读写自洽，不污染 globalThis），原型链属性（如 `window` / `location`）用真正的全局对象，行为与原生一致。
