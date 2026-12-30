---
"byteveil": patch
"@byteveil/core": patch
---

放宽 AOT 词法保护检查静态化证明：可证明的 `try/catch/finally` 与仅捕获非受保护绑定的嵌套函数也省略 `mark-tdz` / `mark-const`；标量替换支持稠密数组字面量的 `.length` 折叠。
