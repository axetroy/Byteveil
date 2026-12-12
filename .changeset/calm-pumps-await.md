---
"@byteveil/core": patch
"byteveil": patch
---

异步任务泵改为「一个泵一个 Promise」，await 的微任务与 Promise 观察次数与原生一致

- 旧实现每轮唤醒都新建一个 idle promise 再用 `await` 等待，收尾再用 `.finally`：
  `await` 会走 PromiseResolve、`.finally` 会走 SpeciesConstructor，两者都读
  `constructor`。用户改写 `Promise.prototype.constructor`（或在 await 前后统计
  微任务）时，能观察到原生没有的额外读取与额外一个微任务
- 现在泵在启动时建一个 promise，全部任务结束时一次性 resolve，不再有每轮唤醒的
  promise 分配，也不再需要 `.finally` 收尾
- 修复后 `await 42`、`await {…}`、`await somePromise` 的 constructor 读取次数与
  then 调用次数与原生完全一致（此前分别多 3 / 3 / 4 次读取，且会原地调用一次
  then 走 thenable 路径）
- Test262：for-await-of 的 ticks/constructor 用例 3 例中 2 例转为通过，
  pass 17067 → 17069，无新增失败
