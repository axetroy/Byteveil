---
"byteveil": patch
"@byteveil/core": patch
---

聚合模块中安全直连模块顶层函数名

多目标聚合产物在以下条件同时成立时，把模块顶层函数声明根的 `load-global` 解析直接落到模块内函数句柄（运行时 `nameToFunc`），跳过宿主桥接包装器的调用往返：

- 输出为 module / IIFE 且源码为 ES module，目标为顶层函数声明；
- 该名字在整份源码中从未被写入、不是 import，宿主代码不含 eval / Function / with。

任一条件不满足时保持原有 `LOAD_GLOBAL` 桥接路径；函数名写入、自递归与全局词法遮蔽语义与原生一致。
