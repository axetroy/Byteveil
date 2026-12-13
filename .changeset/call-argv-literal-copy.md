---
"@byteveil/core": patch
---

调用路径微优化：实参数组改用数组字面量取值，闭包环境记录只在入口函数上写入。

`stTakeTop` 原先对每次 `CALL` 的 `argv` 都做 `new Array(n)` + `setPrototypeOf(null)`

- 逐槽写入（HOLEY 元素 + 改原型）。参数个数 ≤ 4 时改为按个数写数组字面量：字面量的
  索引由引擎按 `CreateDataProperty` 安装，不经过 `[[Set]]`，因此既不需要零原型来躲开
  `Array.prototype` 上的数字 setter（Test262 有这类用例），又能保持 PACKED 元素。

> 4 个参数维持原路径。

`MAKE_CLOSURE` 里的 `funcEnvByFid[fid] = frame.environment` 原先每个闭包创建都写一次
数字键，而这张表只服务模块入口函数（`fid 0`）按名字的全局解析（`nameToFunc` 只注册
入口函数），改为只对 `fid === 0` 写。

- 已证伪：`CALL` 惰性拷贝实参（`栈 + 起始下标` 交给帧，真读 `arguments` 时才落成
  数组）。给 dist 打补丁跳过整个 `argv` 构造只再快约 1%（噪声内），说明小数组分配
  已接近免费，不值得为此增加两个帧字段与取值辅助函数，见 DESIGN §11.2.3。
- 新增 `arguments` 测试覆盖 4 / 5 个实参的两条取值路径与 rest 参数。

基准（Node 26、`createExecutor` 复用执行器、5000 轮）：`closure-capture`
622 → 503 ms（**−19%**，其中字面量取值 −15%、环境写入收敛 −5%）；
`recursive-fib` 2021 → 1670 ms，其余场景在噪声内。Test262 17006/17006，mismatch=0。
