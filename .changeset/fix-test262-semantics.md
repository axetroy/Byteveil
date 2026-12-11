---
"@byteveil/core": patch
---

修复 test262 暴露的异步生成器与 for 循环 let 绑定语义缺口

- 异步生成器的 yield* 优先使用 Symbol.asyncIterator 协议，缺失时才回退到 Symbol.iterator，修复多条 async-gen-method 用例失败
- 同步入口 spawn 的 async 任务自动启动任务调度泵，避免 for-await-of 用例因 async test timed out 失败
- for (let/const i = ...) 的循环变量每轮迭代生成独立绑定，闭包捕获本轮值而非共享变量
- 异步生成器完整实现 yield* 委托协议：AsyncFromSyncIterator（值先 await、done 先于 value 读取）、async 迭代器的 await 与 throw/return 委托、AsyncIteratorClose，以及 next/return/throw 请求串行队列
- 异步生成器的 yield 值按 AsyncGeneratorYield 语义先 await；`.return(v)` 的值先 await（AsyncGeneratorAwaitReturn）；async 函数的 `return expr` 隐含 Await
- `arguments = v` 与解构赋值中的 arguments 目标解析到隐藏 @arguments 绑定（此前被当作隐式全局写入而静默丢弃）
