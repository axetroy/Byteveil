---
"@byteveil/core": patch
"byteveil": patch
---

新增 DIV_LOCALS 与 MOD_LOCALS 局部融合指令，减少除法与取模热路径的解释开销。

- IR 优化器可把 `load-local a; load-local b; binary /` 与 `%` 融合为单条指令
- 解释器与编译器同步支持新指令
- 保持所有差分测试与 Test262 基线通过
