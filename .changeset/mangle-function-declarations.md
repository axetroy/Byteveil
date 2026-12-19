---
"@byteveil/core": minor
"byteveil": minor
---

混淆模式下顶层函数声明也参与改名，宿主桥接不再输出 `\\uXXXX` 转义

- 被虚拟化函数引用、但自身未虚拟化的函数声明改名为 `_$xxxx` 不透明标识符
- 桥接键与读写回调均为普通 ASCII，产物更短、可读性更好
- 通过 `Object.defineProperty` 恢复 `.name`，保持 `Function.prototype.name` 的可观察语义
- `export function` 保持原名，避免改变对外的导出契约
