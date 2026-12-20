---
"byteveil": minor
"@byteveil/core": minor
---

新增指令融合：槽位与常量比较 + 条件跳转（`<` / `<=`）

- 将 `if (n <= 1)` 这类「局部变量 vs 常量阈值」的读槽 + 压常量 + 比较 + 条件跳转四条分发融合为 `CMP_LESS_THAN_LOCAL_CONST(_SHORT)` / `CMP_LESS_EQUAL_LOCAL_CONST(_SHORT)`（opcode 259-262）
- 保持展开语义与抛错顺序：读槽 TDZ 检查在前，比较可触发用户 `valueOf`，为假才跳转
- 新增 `LAYOUT_SLOT_CONST_TARGET(_I8)` 布局，常量池重排按常量操作数位置回填
- 字节码格式版本提升至 16（新增逻辑 opcode 259-262），旧版本产物不再被新解码器接受（破坏点）
