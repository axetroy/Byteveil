---
"byteveil": patch
"@byteveil/core": patch
---

优化 VM 运行时热调用路径，降低反复调用同一模块函数的开销

`createRuntime` 为每个函数预建并缓存执行引擎，`rt.call` 直接进入解释器主循环，避免每次调用都经过 `executeRegModule` 的引擎缓存查找与选项对象构建。在递归密集型场景（如 `recursive-fib`）上 VM 执行耗时降低约 8%，整体基准套件 VM 总耗时降低约 4.6%。
