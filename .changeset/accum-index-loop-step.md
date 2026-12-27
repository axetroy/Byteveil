---
"@byteveil/core": patch
"byteveil": patch
---

为 `arguments` 遍历和数组下标累加循环增加循环步超级指令，并清理两条已无发射点的旧指令

- 新增 `accum-index-loop-step`：把 `target += base[index]`、`index += 1` 与 `index < base[key]` 回边判断合并为单条指令，`arguments-obj` 与 `array-sum` 等循环每轮少一次分发；`let`/`const`/getter 等语义与展开执行保持一致。
- 移除不再被编译器发射的旧指令 `STORE_CONST_LOCAL` (256) 与 `SPREAD_NEXT` (300) 及其 IR / 运行时实现；编号保留为占位，不影响现有字节码编号与产物兼容性。
