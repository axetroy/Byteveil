---
"byteveil": minor
"@byteveil/core": minor
---

字节码格式支持可配置的 Opcode 位宽（1 字节兼容旧产物 / 2 字节扩展到 65536 个物理编号）

- 容器头部新增 `opcodeWidth` 字段，宽度标志位增加第 2 位（0=1 字节，1=2 字节）
- 编码器、解码器、反汇编器、常量池重排与运行时解释器均按声明的位宽读写 Opcode
- `FORMAT_VERSION` 提升至 13，旧版本产物不再被新解码器接受
