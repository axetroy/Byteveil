---
"@byteveil/core": minor
---

新增 `ADD/SUB/MUL/DIV/MOD_ACCUM_LOCAL_INDEX`（ISA 167–171）：把索引元素累加
`s += arr[i]` 的 `LOAD_LOCAL2; LOAD_LOCAL; GET_PROP; BINARY; STORE_LOCAL`
（5 条、13 字节）融合成一条 7 字节指令，中间值不再入操作数栈。

- 新增 `slots3` 操作数形态（目标 / 接收者 / 索引三个 u16 槽位），反汇编与
  解码同步支持。
- 运行时逐项照搬展开形态的顺序：读三槽（TDZ）→ 属性读取（含 null 检查、
  私有 mangled 成员校验、getter）→ 算术（可能触发 valueOf）→ 目标槽的
  constant / fnNameBinding / tdz 检查 → 写回。
- IR 各 pass 同步登记；新增 `accum-local-index-local.test.ts` 覆盖五种
  运算符、不融合形态、getter、ToString、异常顺序与 const/TDZ。

基准（Node 26、新口径）：`array-sum` vmMs 97.7→64.0ms、输出 235→223 B；
其余场景无回退。
