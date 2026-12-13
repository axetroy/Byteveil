---
"@byteveil/core": patch
---

降低每次顶层调用的固定开销：实参复制走数组字面量、顶层 callee 句柄复用、特性上下文惰性创建。

按场景单独剖析（而不是看全场景聚合）后，一条只有 3 条指令的函数每次 `call` 要花
1.7 µs，其中 `step` 只占 6.8%：GC 26.4%、`createExecState` 16.6%、
`CTOR_WRAPPERS` 11.2%、`pushFrame` 6.1%。三处改动：

- `copyArgs` 对 ≤4 个实参改用数组字面量。原先一律 `Object.defineProperty` 逐槽
  建索引（为了不被 `Object.prototype` 上的数字 setter 拦截），单次复制约 150 ns；
  数组字面量的索引由引擎按 CreateDataProperty 安装，同样不经 `[[Set]]`。
- 顶层 callee 句柄按 fid 缓存（`Runtime.getTopHandle`），不再每次 `makeFunction`
  建一个带闭包 + 6 次属性写的函数对象。顶层句柄没有环境 / home / brand，缓存也让
  `arguments.callee` 的对象身份跨调用稳定（与原生一致）。
- `ExecState.featureCtx`（含 `suspend` 闭包与一对访问器）改为首次分发到特性 Opcode
  或恢复钩子时才创建；热路径写成 `vm.featureCtx ?? createFeatureCtx(vm)`——把
  「是否已建」判断关进函数里调用会让 `for-of` 场景稳定慢 15%。

顺带删掉 `Runtime.funcEnvByFid`：上一轮把写入限制成只对 fid 0 写，而唯一读取点只对
非 0 fid 读，它已是纯死状态（`fid 0` 本来就取 `undefined`），行为不变。

微基准（复用执行器、20 万轮、ns/次）：`object-property-access` 1607 → 527、
`conditional-branch` 1827 → 552、`logical-ops` 1813 → 385、`closure-capture`
3391 → 1309、`deep-recursion` 7065 → 4821、`recursive-fib` 143206 → 106303。

`bench-suite`（min-of-5、新旧 dist 交替）：`string-concat` 238–243 → 170–198 ms、
`recursive-fib` 724–799 → 584–587 ms、`closure-capture` 154–155 → 115–117 ms、
`array-sum` 28.7–30.6 → 24.7–24.8 ms、`countdown(80)` 27.6–28.2 → 24.9–25.0 ms；
`nested-loop` / `array-iteration` 在噪声内。详见 DESIGN §11.2.8。

新增 `test/top-level-call.test.ts`：实参复制不触发 `Object.prototype` 上的数字
setter（这条用例当场抓到缓存容器必须用裸数组），以及 `arguments.callee` 上的用户
标记跨调用可见。
