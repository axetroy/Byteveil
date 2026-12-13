---
"@byteveil/core": minor
---

新增 `ADD/SUB/MUL/DIV/MOD_ACCUM_LOCAL`（ISA 156–160）：把算术赋值 `s += i` 的
`*_LOCALS a b; STORE_LOCAL a`（8 字节、两次分发）融合成一条 5 字节读改写指令，
结果不再经过操作数栈。

- 优化器把块内 `*-locals a b` + `store-local a`（同槽）融合为 `accum-local`；
  右操作数是编译期常量时走 `binary-const`，不产生该指令。
- 运行时逐项照搬展开形态的顺序：读两个槽（TDZ 检查）→ 计算（可能调用用户
  `valueOf`）→ 检查目标槽的 constant / fnNameBinding / tdz → 写回。`const c; c += b`
  的 TypeError 必须在 `valueOf` 之后抛，因此不在优化器里按 protected 绑定排除。
- IR 各 pass（verifier / slots / relocate / constant-prop）与 builder / compiler /
  disassembler / decoder 同步登记；新增 `accum-local-fusion.test.ts` 覆盖五种
  运算符、不融合形态、const/TDZ/valueOf 顺序与闭包捕获。

基准（Node 26、`bench-suite` 5000 轮）：`arithmetic-sum` 减速比 155.97× →
115–125×，`sum` 载荷 206 B → 202 B；其余 11 个场景无回退。Test262 17006/17006。
