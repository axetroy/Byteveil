---
"@byteveil/core": patch
"byteveil": patch
---

优化宿主绑定桥接 `__bv_bridge` 的生成模板，降低访问器每次读写的运行时开销：

- 没有 TDZ 的绑定改为生成精简版 accessor：getter 直接返回 `read()` 结果，setter 只调用一次合并了可达性读取与写入的 `write` 回调，不再先 `read()` 再 `write()` 调用两次回调。
- ESM 严格输出下 setter 直接赋值，省去多余的预读；`iife` / `script` 等非严格输出仍用 `void` 预读，保持“产物被搬出声明作用域时不会静默创建全局属性”的语义。
- 有 TDZ 的模块体虚拟化路径保持原有哨兵检查与 const 写入抛错行为不变。
- 简化 `seed` 非 0 时的键名解码：单层 `for` + `parseInt` 取代手写十六进制内层循环，掩码基数预计算为 `seed & 255`；所有绑定名均为不透明标识符时省略整个解码分支。
