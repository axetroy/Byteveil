---
"@byteveil/core": minor
---

perf(core): 平坦帧函数自增/自减改用无保护专用指令

新增 `PLAIN_INCREMENT_LOCAL` / `PLAIN_DECREMENT_LOCAL`（表驱动处理器，不扩大主循环 switch），编译期由 `PLAIN_OPCODE_ALIAS` 在无保护函数中原位改写。此前 `while (i < n) { i++; ... }` 这类形态仅因自增指令被挡在平坦帧之外；现在可进入裸值数组帧并省去 TDZ / const / fnNameBinding 检查。字节码格式版本升至 27。
