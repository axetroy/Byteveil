---
"@byteveil/core": patch
"@byteveil/plugin": patch
"byteveil": patch
---

压缩模块体虚拟化的生成代码：`__bv_init` 从逐绑定 `if` 改为 `switch`，顶层解构声明的属性 setter 提取为共享的 `__bv_pattern` 辅助函数，减少重复代码和产物体积；运行行为保持不变。
