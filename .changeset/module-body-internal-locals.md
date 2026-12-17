---
"@byteveil/core": patch
"@byteveil/plugin": patch
"byteveil": patch
---

模块体虚拟化只把导出绑定提升到宿主层，非导出的顶层变量、函数与类留在虚拟函数内部作为 VM 局部绑定，不再生成对应的宿主声明与桥接代码，减少内部名称与实现细节暴露；导出绑定的活绑定、TDZ 与错误语义保持不变。
