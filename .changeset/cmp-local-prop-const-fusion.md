---
"@byteveil/core": minor
---

新增 `CMP_*_LOCAL_PROP_CONST(_SHORT)`（ISA 172–187）：把
`for (let i = 0; i < arr.length; i++)` 的条件
`LOAD_LOCAL2; GET_PROP_CONST; BINARY; branch`（4 次分发）融合成一条带出边的
比较跳转指令，八个关系运算符各含短 / 长跳转形态。

- 新增 `slots2-const-target-short` / `slots2-const-target` 操作数形态，反汇编与
  解码同步支持短跳升格。
- 指令级出边统一登记到 `ir/successors.ts`，活跃性、不可达块消除、验证器共用
  同一定义，避免漏边导致仍可达的块被删。
- 运行时照搬展开顺序：读两槽（TDZ）→ 属性读取（含 getter / 私有校验）→
  原生比较 → 为假跳转。新增 `cmp-local-prop-const.test.ts` 覆盖八运算符、
  不融合形态、getter / 字符串 / NaN / TDZ / 抛错时机。

四条融合合计基准（Node 26、新口径 `createExecutor`、5000 轮）：
`array-sum` 97.7→61.1ms、`string-concat` 54.3→40.3ms、
`object-property-access` 17.5→16.3ms、`array-iteration` 230.6→223.7ms；
其余场景无回退。Test262 17006/17006。
