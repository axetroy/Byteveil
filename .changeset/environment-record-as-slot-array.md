---
"@byteveil/core": patch
---

环境记录与槽位数组合并为一个对象：每帧少一次分配，局部变量读取少一次字段加载。

原先每个函数帧有「环境记录对象 `{ parent, cells }` + 内部 cells 数组」两个对象。
现在环境记录**本身就是**槽位数组（`EnvironmentRecord extends BareArray<Cell>`），
词法外层存在末尾多出来的那一格元素里，由 `envParent()` 读回：`frame.environment[i]`
直接取绑定，`REFRESH_BINDING` 换整个数组、父指针随整段复制带走，帧字段一个不加。

父指针刻意**不做命名属性**：数组实例挂命名属性要单独分配一份 PropertyArray，
3e6 次分配的微基准里命名属性版 29.0 ms、纯数组版 22.6 ms——正好吃掉「少一次对象
分配」省下的那 ~2 ns/帧；「裸数组 + 事后挂 parent」的工厂形态更差（48.8 ms，每次
挂属性都走一次数组 map transition）。

实测（独立进程、每轮 7 采样、新旧 dist 交替、四块时间窗）：`array-sum`
23.4–24.4 → 23.0–23.7 ms、`nested-loop` 663–670 → 657–661 ms、`deep-recursion`
130–133 → 126–130 ms；`recursive-fib` / `closure-capture` / 短函数调用在噪声带内。
六场景中位数合计 1339 → 1306 ms（−2.5%）。收益来自「每次绑定读取少一次字段加载」
而不是分配——分配成本与旧实现打平，这也解释了循环密集场景一致变快、调用密集场景
打平。

顺带把裸数组（`BareArray` / `createBareArray`）从 `vm/helpers.ts` 提到
`runtime/bare-array.ts`，供环境记录与操作数栈共用同一份定义。

验证：vitest 948/948（127 文件）、Test262 17006/17006（mismatch=0）、
check-dispatch 197 逻辑指令 / 88 内联、基线已重生成。
