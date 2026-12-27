---
"@byteveil/core": minor
---

perf(core): 数组字面量展开编译期折叠为单条指令

`[...[a, b, c]]` 编译期把同块紧邻的 `MAKE_ARRAY n; SPREAD_TO_ARRAY` 折叠为新增的 `SPREAD_ARRAY_LITERAL n`，运行时守卫 `Array.prototype[Symbol.iterator]` 未被篡改时直接复用字面量数组（省去迭代协议与浅拷贝），篡改时回退宿主原生展开。折叠后该类函数还可进入平坦帧。字节码格式版本升至 28。
