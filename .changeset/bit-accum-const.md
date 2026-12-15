---
"@byteveil/core": minor
---

编译器新增位运算常量累加融合：局部变量的 `x <<= 1` 等（右操作数为编译期常量）的位运算复合赋值，从三条指令压到一条。

- 新增 `BIT_*_CONST_ACCUMULATE_LOCAL` 族指令（`&= |= ^= <<= >>= >>>=`）。
- 位运算没有独立的 `BINARY_CONST` 形态，融合规则直接识别 `load-local; push-const; binary; store-local` 四元组。
- 运行时逐项保留展开语义（读旧值 → 取常量 → 位运算，数字 / BigInt 交给 JS 原生 → 写保护检查 → 写回），差分测试覆盖移位、位运算、循环与 BigInt。
