---
"@byteveil/core": patch
---

内部数组不再用 `setPrototypeOf([], null)` 切断原型链，改用截断原型链的 `Array` 子类。

操作数栈、槽位数组（cells）、帧数组原先都是零原型数组，目的是让下标写入不沿原型链
撞上用户装在 `Array.prototype` 上的只读数字属性（Test262 有这类用例）。但 V8 在把数组
原型改成非 `Array.prototype` 时会**把元素规范化成字典模式**，此后每次下标读写都走哈希
表（实测 2 ns → 17 ns）——而这些数组恰好是每帧新建、每次压栈/填参都写的对象，
代价直接落在每次函数调用上。

现在用 `class BareArray extends Array` 并把 `BareArray.prototype` 的原型设为 `null`：
实例元素保持快速模式，原型链上同样没有任何数字属性，也不继承数组方法（调用点只用
下标与 `length`）。另外给它一个指向 `Array` 的 `Symbol.species`，避免 `slice` 之类的
派生数组操作产出没有数组方法的裸数组。

- 覆盖操作数栈、`pushFrame` 的 cells、`REFRESH_BINDING` / `arguments` 映射的复制、
  `stTakeTop` 的大参数分支、以及三处帧数组创建。

基准（Node 26、`createExecutor` 复用执行器、5000 轮）：`recursive-fib`
1687 → 673 ms（**2.5×**）、`deep-recursion` 300 → 128 ms（2.3×）、`closure-capture`
496 → 343 ms、`conditional-branch` 7.7 → 4.2 ms、`logical-ops` 10.3 → 5.2 ms；
基准总计 `slowdown` 10.87× → **6.77×**。Test262 17006/17006，mismatch=0。
