---
"byteveil": patch
"@byteveil/core": patch
---

预解码为对齐的 Uint16Array 指令字流

- 加载期把短跳转升格为绝对跳转，并把操作数展开为 u16，使每条指令长度对齐
- 解释器读取器直接按 Uint16Array 指令字取 opcode 与操作数，省去逐字节拼装
- 解析器校验跳转目标时修正目标操作数位置换算
