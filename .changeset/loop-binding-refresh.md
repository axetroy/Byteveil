---
"@byteveil/core": patch
---

perf(core)：不为未被闭包捕获的循环变量发射 REFRESH_BINDING

`for (let i …)` / `for (const x of …)` 每轮迭代都会换一枚新 Cell，唯一的目的是让
**此前创建的闭包**各自捕获本轮的值。没有嵌套函数引用该绑定时，槽位身份不可观察，
这次刷新纯属浪费——而它的运行时实现要复制整张 cells 数组再新建一枚 Cell，是循环
热路径上最贵的一条指令。

实测（`benchmarks/bench.mjs`，`sum(1000)` × 2000 次）：该指令占执行时间的约 25%，
删掉后 VM 相对原生的耗时比从 **376× 降到 186×**（约 2×），`sum` 的字节码同时
从 218 B 减到 214 B。

- 编译器按 `binding.captured` 过滤：被捕获的绑定仍然逐轮刷新，语义不变
- 新增 `loop-binding-refresh.test.ts`：同时守住「该省的要省」（未捕获时不发射）
  与「该留的必须留」（捕获时按迭代取值，含解构目标、循环体内改写、嵌套循环）
- Test262 `statements/for` 2188 例、`statements/for-of` 659 例、`statements/for-in`
  62 例全部通过

顺带记录两条**否定结论**（DESIGN §8.5 / §11.4、ROADMAP §8.3）：

- 把 27 个热门表驱动 opcode 搬进主循环 `switch` 实测**慢 5–8%**，`switch` 变大后
  指令缓存与跳转表密度反而变差；「内联越多越快」不成立。
- 局部值编号（CSE/GVN）在本 ISA 上恒为负收益：栈式编码下暂存一个值要付
  `dup` + `store-local`（3 字节），而重算一条 `mul-locals` 只有 3 字节，
  少于 4 次复用不可能省字节。SSA 化之后也一样，所以不以 CSE 为理由做 SSA。
