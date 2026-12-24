---
"byteveil": patch
"@byteveil/core": patch
---

内联高频 CONSTRUCT 与 THROW 处理器

- 类实例构造热路径直接在解释器主循环内压入构造帧，省去分发表间接调用与上下文写回
- THROW 内联为主循环单条指令；冷路径（异步构造、默认派生类、原生构造）保留辅助函数
