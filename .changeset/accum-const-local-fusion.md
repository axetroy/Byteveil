---
"@byteveil/core": minor
---

新增 `ADD/SUB/MUL/DIV/MOD_CONST_ACCUM_LOCAL`（ISA 161–165）：把右操作数为编译期
常量的算术赋值 `s += "x"` 的 `LOAD_LOCAL; *_CONST; STORE_LOCAL`（9 字节、三次
分发）融合成一条 5 字节读改写指令。

- 优化器把块内 `load-local a; binary-const op k; store-local a` 融合为
  `accum-const-local`；右值是另一个槽位时仍走 `accum-local`。
- 运行时逐项照搬展开形态的顺序：读槽（TDZ）→ 计算（可能触发 `valueOf`）→
  constant / fnNameBinding / tdz 检查 → 写回。
- IR 各 pass 与字节码后端同步登记；新增 `accum-const-local-fusion.test.ts`
  覆盖五种运算符、不融合形态、const/TDZ/valueOf 顺序。

基准（Node 26、新口径）：`string-concat` vmMs 54.3→40.5ms、输出 221→217 B；
其余场景无回退。
