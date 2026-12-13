---
"@byteveil/core": minor
---

新增 `for…of` 专用指令 `ITERATOR_OPEN` / `ITERATOR_NEXT`（ISA 188 / 189）：把
循环头从「CALL next + IteratorResult 对象检查 + 读 done + 分支 + 读 value」
十余条指令压到一条读两槽的 `ITERATOR_NEXT`。

- `ITERATOR_OPEN`：完整实现 GetIterator 的三个抛错点（迭代器方法缺失 / 不可
  调用 / 返回值非对象），内建数组且 `Symbol.iterator` 未被篡改时压入内部快速
  迭代器，跳过迭代器对象分配与逐元素 `Reflect.apply`。
- `ITERATOR_NEXT`：直接读循环前置块缓存的迭代器与 `next`（`next` 仍只读取一次，
  不会每轮触发 getter），按「先 value、后 done」压栈；`done` 为真时不读 `value`，
  与规范的求值顺序一致。
- `IteratorClose` 语义不变：`break` / 异常仍走原有的 close 处理器；`next()`
  自身抛错与「结果非对象」不关闭迭代器。
- 新增 `slots2` 操作数形态（两条 u16 槽位），反汇编与解码同步支持。
- 新增 `for-of-iterator.test.ts`：数组 / 字符串 / Map / Set、迭代中改变长度、
  `next` getter 只触发一次、`done` 与 `value` 求值顺序、非对象结果、不可迭代值、
  `break` 触发 `return()`、篡改 `Array.prototype[Symbol.iterator]` 回退、
  稀疏数组、嵌套循环与闭包捕获。

基准（Node 26、`createExecutor` 复用执行器、5000 轮）：`array-iteration`
227.4 → 68.1ms（**3.3×**），产物 449 → 265 B；其余十一个场景无回退
（最大波动 1.03×，均在容差内）。Test262 17006/17006，mismatch=0。
