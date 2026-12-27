---
"byteveil": patch
"@byteveil/core": patch
---

入口函数自递归调用专化（`CALL_SELF`）

- 编译期识别函数体内以入口函数名为被调用者的调用，保留 `LOAD_ENTRY_FUNC` 的求值顺序与词法遮蔽 / TDZ 语义，仅将调用点发射为 `CALL_SELF`
- 运行时栈上被调用者确为入口函数句柄时直接按模块第 0 个函数的元数据建帧，省去通用 `CALL` 的句柄判定与调用标志解码；被遮蔽或其它值自动回退到与 `CALL` 一致的慢路径
- 新增 `CALL_SELF` 指令（平坦帧安全）；`recursive-fib` 微基准 626.8ms → 569.7ms（-9.1%），`deep-recursion` 113.1ms → 105.4ms（-6.8%）；新增差分测试覆盖递归求值、嵌套闭包、全局词法遮蔽与 TDZ 边界
