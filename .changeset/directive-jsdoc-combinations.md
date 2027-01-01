---
"byteveil": patch
"@byteveil/core": patch
---

修复 `@virtualize` / `@native` 与 JSDoc 注释组合时的归属判定：紧邻函数的连续注释（中间只有空白或 `export`）现在视为同一组，无论指令写在 JSDoc 上方、下方还是 JSDoc 内部都能生效；多个指令同时出现时以最靠近函数的为准。
