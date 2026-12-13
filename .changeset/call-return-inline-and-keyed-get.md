---
"@byteveil/core": patch
---

`CALL` / `RETURN` 内联进主循环，属性读取改用键控读取（去掉 `Reflect.get` 包装）。

`OP_HANDLERS` 的兜底分支是 `handler(vm)`——一个调用点服务一百来个处理器，对 V8 是
完全多态的间接调用，无法内联，且每次都要写回 `vm.frame` / `vm.r` / `vm.frames` /
`vm.returnValue`。`CALL` 与 `RETURN` 在递归场景里占指令数的一半以上，把这两个 case
搬进主 switch 并从处理器表删除（`scripts/check-dispatch.mjs` 守护不重复登记）：

- `recursive-fib` fib(12)×3000：318–334 → 298–316 ms
- `deep-recursion` countdown(80)×8000：164–184 → 149–168 ms
- 其余场景在噪声内（`matMul` 219–224 → 220–223 ms）

`GET_PROP` / `GET_PROP_CONST` / `GET_PROP_LOCAL_CONST` 原先用
`Reflect.get(Object(base), key, base)` 取属性。语义上没错（非对象基对象先 ToObject、
以原始值为 receiver），但 `Reflect.get` 是通用内建调用，V8 优化不出单态键控读取；
而 `base[key]` 的语义与之逐位等价：

- `array-sum`（`s += arr[i]`）20000 轮：209–215 → **125–137 ms（−38%）**
- `object-property-access` 30 万轮：428–430 → 386–416 ms
- `closure-capture` 8000 轮：479–538 → 434–452 ms

`SET_PROP` 不改：`Reflect.set` 的布尔返回用于严格模式判定，赋值表达式在不可写属性上
直接抛 TypeError，两者语义不同。

顺带记录三个证伪结论（DESIGN §11.2.7）：把操作数解码摊进主循环（两百多个 call site
的局部 `pos` + 边界写回，只换整体 ~3%）、`readOperand` 直读（变慢）、操作数栈预分配
容量（变慢 ~8%）。
