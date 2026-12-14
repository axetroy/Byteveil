---
"@byteveil/core": minor
---

循环回边融合：`for (let i = 0; i < n; i++)` 的回边从「inc-local + jump + cmp」压成
一条 `inc-cmp-*` 指令。

新增 8 条 opcode（行为完全等价，只是减少一次分发）：

- `INC_CMP_LT_LOCAL_PROP_SHORT/LONG`、`INC_CMP_LE_LOCAL_PROP_SHORT/LONG`：
  `slot += 1` 后与 `second[key]` 比较（`i < arr.length`）。
- `INC_CMP_LT_LOCALS_SHORT/LONG`、`INC_CMP_LE_LOCALS_SHORT/LONG`：
  `slot += 1` 后与另一个槽位比较（`i < n`）。

自增部分与 `INC_LOCAL` 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
`CMP_*` 一致；两者之间没有可观察点，因此不改变任何读取次数（`arr.length` 仍然
每轮重读，循环上界仍随循环体内的改写变化），不同于把属性提到循环外的 LICM。

实测（独立进程、每场景 7 轮取 min、新旧 dist 交替）：`arithmetic-sum` −11%、
`nested-loop` −5%、`array-sum` −7%。
