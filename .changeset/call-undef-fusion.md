---
"byteveil": patch
"@byteveil/core": patch
---

无接收者调用不再经过 `PUSH_UNDEFINED`：编译期把 thisArg 标记进 `CALL` 操作数

- 编译器识别 `f(x)`、`f()` 这类没有接收者的调用，把「栈上没有 thisArg」标志编码进 CALL 实参个数操作数的 bit 7，运行时直接按 `undefined` 处理 thisArg，省去一次指令分发与压栈
- 不新增 opcode / switch 分支；成员调用、参数展开以及实参超过 127 个的调用保持原路径
- 语义不变：严格 / 非严格 this 绑定、生成器、异步与宿主函数调用行为与原生一致；字节码格式版本升至 20
