---
"byteveil": patch
"@byteveil/core": patch
---

继续降低解释器热路径开销并修正类型转换边界

- 计算键方法与类访问器创建时直接写入最终名称，省掉创建后再改名的指令
- 数组与参数展开改用原生展开指令，单段展开不再经过裸数组与原型恢复，多段展开去掉逐元素字节码循环
- 核心与特性 Opcode 合并为单一分发表，降低特性指令的通用分发开销
- 修正 Symbol.toPrimitive 不可调用时的 TypeError 语义，并保持自定义 globals Proxy 的完整陷阱行为
