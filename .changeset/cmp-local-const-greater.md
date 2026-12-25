---
"byteveil": patch
"@byteveil/core": patch
---

扩展槽位-常量比较融合到 `<` / `<=` / `>` / `>=` 及常量在左的形态

- 新增 `CMP_GREATER_THAN_LOCAL_CONST(_SHORT)`、`CMP_GREATER_EQUAL_LOCAL_CONST(_SHORT)` 与平坦帧 PLAIN 短跳变体，字节码格式版本升至 18；`x > c`、`x >= c` 以及 `c < x`、`c <= x` 等降为单条比较跳转指令，不再经过 `PUSH_CONST` + 通用比较 + 条件跳转
- `>` / `>=` 直接使用原生 JS 比较语义，不用反转 `<=` / `<` 分支代替，保证 NaN 与对象 `valueOf` 行为与原生一致
- 常量在左的形态仅在常量为原始值时交换，避免对象常量与局部值的 ToPrimitive 顺序变化
