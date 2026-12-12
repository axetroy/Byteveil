---
"@byteveil/core": patch
"byteveil": patch
---

全局代码顶层的 `let` / `const` / `class` 按规范登记到 realm 的全局词法环境：

- 不作为全局对象属性，同一 realm 的后续脚本 / 间接 eval 能读到已有绑定；
- 跨脚本重复声明、或与 `var` / 不可配置全局属性冲突时抛 `SyntaxError`；
- 初始化前读取（含 `typeof`）按 TDZ 抛 `ReferenceError`。
