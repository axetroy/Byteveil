---
"byteveil": patch
"@byteveil/core": patch
"@byteveil/plugin": patch
---

for 循环回边分支方向反转，热循环每轮省去无条件回跳

- 循环回边融合指令 `inc-cmp-local` / `inc-cmp-local-prop-const` 改为「比较为真直接跳回循环体、为假落到循环出口」，原先每轮迭代末尾紧跟的无条件 `JUMP_SHORT` 不再生成；比较语义（含 NaN 与强制转换）保持不变。
- 回边对应的 `INC_CMP_*` 字节码跳转极性同步反转，字节码格式版本升至 25。
