---
"@byteveil/core": minor
---

新增 `PAUSE` 指令（逻辑编号 190）：生成器 body 起点改为显式指令，去掉帧上的 `pauseAt` 偏移。

原实现靠帧上的 `pauseAt` 字段实现「创建生成器对象时只执行 prologue」：`pushFrame`
之后由外部赋 `frames[0].pauseAt = codeOffset + bodyOffset`，主循环**每一轮**都要
比较 `frame.pauseAt !== undefined && r.pos === frame.pauseAt`。它有两个问题：同步
函数每步都白付一次字段加载 + 比较；帧对象出现两种 shape（普通帧没有该字段，生成器
首帧由外部追加）。

现在编译器在 `prologue-end`（生成器 body 起点）发射一条 `PAUSE`，运行时在该 case
直接挂起，`bodyOffset` 改为指向 `PAUSE` 之后；`VMFrame.pauseAt`、两处外部赋值、
主循环的比较全部删除。

性能：**未测出稳定差异**（独立进程、新旧 dist 交替各 3 轮：`nested-loop` 759.9 →
709.0 ms、`recursive-fib` 700.8 → 684.0 ms、`closure-capture` 262.0 → 260.5 ms，
均在抖动内）。保留理由是结构：暂停语义由指令表达，帧少一个可选字段，生成器创建
路径少两次外部赋值。

同时记录三条证伪（DESIGN §11.2.9）：

- `stPush` / `stPop` / `readU8` 早已被 Maglev 内联（`--trace-turbo-inlining` 可见），
  它们的占比是写入与边界检查本身，手工展开调用点没有收益。
- 给帧加 `cells` 字段（`frame.cells[slot]` 取代 `frame.environment.cells[slot]`，
  113 处）在噪声内：省一次属性加载 ≈ 多一个帧字段。
- Cell 单态化（`pushFrame` 与 `REFRESH_BINDING` 用同一套 5 字段字面量）是负收益：
  每槽多 3 次字段写的代价高于多态访问，调用密集场景一致偏慢 1–3%。

以及一条测量教训：同进程 import 两份 dist 交替跑会互相干扰 IC 与优化预算（`matMul`
上给出过 −18% 的假象，独立进程复测只剩 −7%）；小幅改动只能用「独立进程 + 每轮多
采样 + min + 多轮看方向」判断。
