---
"@byteveil/core": patch
---

函数句柄构造改为「创建即正确」：不再用 `Object.defineProperty` 写 `name` / `length`。

`length` 与 `name` 都是**不可写**的自有属性，重定义会走 V8 的慢路径，并把函数对象
的 map 推成字典模式——之后每个字段写入与读取都变贵。现在包装器用「计算键」定义属性，
由引擎在属性定义时按属性名做 `SetFunctionName`、按形参个数写 `length`；方法简写还
天然没有 `[[Construct]]` 与自有 `prototype`。形参个数 0–4 直接查工厂表，>4 时只补
一次 `length`。

- 包装器的形参表只为 `length` 服务：实参始终整包 `arguments` 转发，多传的参数不丢。
- 描述符与原生逐位一致（`writable: false`、`enumerable: false`、`configurable: true`），
  新增 `function-handle-shape.test.ts` 对十种形态做严格/原生差分（6 参回落、计算键名、
  空名、生成器自有 `prototype`、`bind` 后 `length` 递减、`caller` / `arguments` 无自有属性）。
- 顺带把四个 flags 标记改为一次读取后按位判断（原来每个分支都重新查 `module.functions`
  并调用 `isGenerator` / `isAsync`），并删除两个从未被读取的重复字段
  （`__functionId` / `__environment`）。

基准（Node 26、`createExecutor` 复用执行器、5000 轮）：`closure-capture`
770 → 614 ms（**−20%**）；`object-property-access` 14.9 → 9.0 ms、
`conditional-branch` 10.9 → 8.0 ms、`recursive-fib` 2179 → 2021 ms，
其余场景无回退。Test262 17006/17006，mismatch=0。
