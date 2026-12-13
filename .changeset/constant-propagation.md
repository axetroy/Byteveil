---
"@byteveil/core": patch
"byteveil": patch
---

中端常量传播：编译期已知取值直接折进指令，并清掉没人读的临时存储

- IR 定型后做一次前向数据流分析，跨基本块把「编译期可确定」的绑定折成常量；被闭包捕获、可被 `store-up` 改写的绑定不参与，`mark-const` 与函数名绑定也排除在外
- 顺带删除从未被读取的临时 `store-local` / `copy-local`，减少无用压栈
- 例：`function f(a){ const A=7,B=11; return a*A+B*B+A*B; }` 指令 13 → 12，代码 28 → 25 字节，并融合出 `binary-const`
- 只影响 IR 与生成的字节码，容器格式与运行时无变化；Test262 全量 17006/17006 保持通过
