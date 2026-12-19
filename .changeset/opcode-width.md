---
"byteveil": minor
"@byteveil/core": minor
---

字节码 Opcode 固定为 2 字节编码，移除 1 字节 opcode 兼容路径

- Opcode 自身固定占 2 字节（小端），不再通过 `opcodeWidth` 字段或 widthFlags bit 2 可配置
- 容器头部移除 `opcodeWidth` 字段，宽度标志位仅保留 bit 0（跳转宽度）与 bit 1（操作数宽度）
- 编码器、解码器、反汇编器、常量池重排与运行时解释器均按固定 2 字节读写 Opcode
- `FORMAT_VERSION` 提升至 13，旧版本产物（含 1 字节 opcode 产物）不再被新解码器接受
