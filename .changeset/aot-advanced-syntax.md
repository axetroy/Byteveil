---
"byteveil": patch
"@byteveil/core": patch
---

AOT 高级语法优化：常量键属性写入融合、switch 整数表累加程序计划与构造快路径

- 新增 `SET_PROPERTY_CONST_LOCAL`（471）超级指令，融合 `store-const-local key; copy-local value; set-property-local obj keySlot valueSlot`（`this.x = x` / `o.a = v` 的固定形状），键常量直接随指令编码；`copy-local` 仅在值槽无其它读取时一并消除，赋值表达式结果等后续读取保持原语义。属性写入的严格帧非空对象路径改为直接赋值（与 `Reflect.set` 的 `[[Set]]` 语义一致），私有键校验与 `null` / 原始值 receiver 行为不变。
- `LOOP_PLAN` 程序计划新增 `switch-accum` mini 指令：`for (...) { switch (x) { case 0: acc += a; ... default: acc += z; } }` 的连续整数表分派 + 同槽同运算符常量累加整段编成一次分发，匹配规则与 `SWITCH_INT_TABLE` 完全一致（仅 number、范围/整数检查，非数字与 NaN / Infinity / 越界走默认分支），保留 TDZ / const / BigInt / 字符串 / 平坦帧与 Cell 帧语义。
- `MAKE_OBJECT` 对 0–4 对键值的内联对象字面量快路径；迭代器慢路径用普通属性访问读取结果对象字段并共享空实参表。
- 新增指令追加在末尾，不改变既有编号与解码兼容性。
