---
"@byteveil/core": patch
"byteveil": patch
---

修复编译代码对 realm 全局词法绑定（宿主脚本声明的顶层 `let` / `const`）的写入

- 严格模式下给这类绑定赋值不再误报 `ReferenceError`
- 赋值写入 realm 的全局词法绑定，不再新建同名全局属性
- 常量绑定赋值按规范抛 `TypeError`
