---
"@byteveil/core": patch
"byteveil": patch
---

修复循环体块内 let/const 被闭包捕获时的语义错误

- `for` / `while` / `do-while` 循环体内用 `let` / `const` 声明并被闭包捕获的变量，此前所有迭代共享同一个 Cell，闭包拿到的都是最后一轮的值
- 现在每次进入循环体块时为这些绑定换一枚新 Cell，闭包按 ECMAScript 块作用域语义捕获各自那一轮的值
- 未被闭包捕获的绑定不受影响，不增加额外的运行时开销
