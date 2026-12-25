---
"byteveil": patch
"@byteveil/core": patch
"@byteveil/plugin": patch
---

编译期消除可静态证明的 `extends` 构造器探测

- `extends null` 与静态可证明必为构造器的父类表达式（类 / 普通函数表达式、从未改写且初值恒为构造器的局部词法 / 函数绑定）不再发射 `CHECK_CONSTRUCTOR`，省去每次类定义求值时的 Proxy `construct` 探测
- 绑定改写（赋值、自增、解构写入、循环目标、与函数声明同名的 `var` 初始化）、可跨脚本改写的全局绑定及动态父类表达式一律保守保留运行时检查；异常与继承语义与原生保持一致
