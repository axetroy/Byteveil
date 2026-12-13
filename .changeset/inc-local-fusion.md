---
"@byteveil/core": minor
---

feat(core)：新增 INC_LOCAL / DEC_LOCAL，融合结果被丢弃的 `x++` / `x--`

`for (let i = 0; i < n; i++)` 的更新表达式原先编成四条指令
（`LOAD_LOCAL; TO_NUMERIC; INC_NUMERIC; STORE_LOCAL`，8 字节、四次分发），
而这条链的值本来就被语句丢掉了。优化器现在把
`load-local b; to-numeric; update-numeric d; store-local b`（同槽）融合成一条
`INC_LOCAL` / `DEC_LOCAL`（2 字节、一次分发）。

- 语义逐项照搬原四条指令：读时 TDZ 检查在前，`ToNumeric` 可能抛错，落槽时的
  常量 / NFE 检查在后。检查顺序换了就会改变抛错时机，例如常量被赋值的
  `TypeError` 必须在 `ToNumeric` 之后才抛。
- 只融合**值被丢弃**的形态：`const y = x++`、`return [x++, x]` 里 `dup` 还在栈上，
  不匹配该模式，因此不会融合。
- 因 `CSE` 结论一致，`inc-local` 也进入了 `slots.ts` 的读写集合（读改写同槽），
  避免槽位复用把仍被读取的临时槽回收。

实测（`benchmarks/bench.mjs`，`sum(1000)` × 2000 次）：`vmMs` 298 → 220，
`sum` 的载荷 214 B → 206 B。连同上一版的循环绑定刷新优化，本轮的累计效果是
`vmMs` 489 → 220（**2.22×**）、载荷 218 B → 206 B。

- 新增 `update-local-fusion.test.ts`：IR 层验证「语句位置融合、值被使用时不合」，
  并用差分测试覆盖 ToNumeric（字符串 / NaN / BigInt / 用户 `valueOf`）、
  常量赋值抛 `TypeError`、TDZ、闭包捕获与自增混用、`while (n--)`
- ISA 编号在末尾追加（136 / 137），`isa-format` 快照随之更新；分发不变量、
  Test262 `statements/for` 2188、`for-of` 659、`for-in` 62、`block-scope` 45、
  `postfix-/prefix-increment/decrement` 全部 mismatch=0
