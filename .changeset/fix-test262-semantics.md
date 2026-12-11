---
"@byteveil/core": patch
---

修复 test262 暴露的异步生成器与 for 循环 let 绑定语义缺口

- 异步生成器的 yield* 优先使用 Symbol.asyncIterator 协议，缺失时才回退到 Symbol.iterator，修复多条 async-gen-method 用例失败
- 同步入口 spawn 的 async 任务自动启动任务调度泵，避免 for-await-of 用例因 async test timed out 失败
- for (let/const i = ...) 的循环变量每轮迭代生成独立绑定，闭包捕获本轮值而非共享变量
