---
"byteveil": patch
"@byteveil/core": patch
---

修复块级作用域 TDZ 重置、负零常量池去重等差分语义问题

- 块级 let / const / using / class 在每次进入块（循环体、switch CaseBlock）时重新进入未初始化状态，修复第二轮迭代读到上一轮残留值而不抛 ReferenceError
- for-of / for-in / switch 内被闭包捕获的块级声明每轮换新单元，闭包正确捕获各自那轮的值
- 常量池去重区分 `-0` 与 `+0`，修复 `'-2' * 0` 等折叠结果丢失负零符号
- 槽位复用与常量传播补齐累加、自增比较与属性累加指令的读写集合，避免临时槽活跃性误判
- 修复 try / using 作用域异常处理器把 try 之前的指令纳入捕获范围的问题
