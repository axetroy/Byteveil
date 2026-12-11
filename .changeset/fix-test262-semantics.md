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
- for await-of 不再对异步迭代器交出的 value 重复 await（只有同步回退路径按 AsyncFromSyncIterator 语义补一次），每轮迭代少一个 microtask，tick 顺序与原生一致
- Await 改用内建路径：不读取可被改写的 `then`（实例自有或原型），并保留一次 PromiseResolve 的 constructor 查找；constructor / species getter 抛错按规范同步转入 async 函数体内的 catch
- 异步生成器的请求队列在 settle 的同一个微任务里继续推进（AsyncGeneratorResumeNext），挂起期间到达的 next/return 不再晚一个 tick
- async 生成器 yield* 在内层没有 return 方法时先把收到的 return 值 await 一次
