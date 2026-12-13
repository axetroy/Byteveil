---
"@byteveil/core": minor
---

新增 `GET_PROP_LOCAL_CONST`（ISA 166）：把 `obj.a` 的 `LOAD_LOCAL obj;
GET_PROP_CONST a`（6 字节、两次分发）融合成一条 5 字节指令，接收者不再绕
操作数栈。

- 优化器把块内 `load-local a; get-property-const key` 融合为
  `get-property-local-const`。
- 运行时逐项照搬展开形态的顺序：读槽（TDZ）→ null/undefined 检查 → 私有
  mangled 成员校验 → `Reflect.get(obj, key, obj)`（receiver 保留原始值）。
- IR 各 pass 与字节码后端同步登记；新增 `get-prop-local-const.test.ts` 覆盖
  不融合形态、getter、原始值、原型链、私有字段与 TDZ。

基准（Node 26、新口径）：`object-property-access` 输出 212→208 B，
vmMs 17.5→16.3ms；其余场景无回退。
