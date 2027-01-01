---
"@byteveil/core": patch
"byteveil": patch
---

在程序计划（LOOP_PLAN）中支持 try-finally 循环：当 finally 体为纯累加（如 `s += 1`）时，将 finally 折叠进正常与异常两条路径，使 try-finally 循环也能进入 LOOP_PLAN 加速路径。语义与原生一致，Test262 无回退。
