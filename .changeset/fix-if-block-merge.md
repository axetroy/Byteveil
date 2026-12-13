---
"@byteveil/core": patch
"byteveil": patch
---

修复 `if` 分支体内再开基本块时后续语句被截断的问题

- `if (cond) { const { x } = obj; ... }`、分支体内嵌套 `if`、循环或 `try` 之后，分支体末尾的块现在会正常接回汇合块，不再悬空在 `unreachable` 上
- 此前分支体内部一旦开新块（解构声明、嵌套条件、循环），分支体剩余语句与 `if` 之后的代码都不会执行，函数直接返回 `undefined`
