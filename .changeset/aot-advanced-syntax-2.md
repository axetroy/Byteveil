---
"byteveil": patch
"@byteveil/core": patch
---

AOT 高级语法优化（二）：静态键对象字面量、常量键值写入与循环程序嵌套累加

- 新增 `MAKE_OBJECT_KEYS`（472）：全静态键对象字面量直接把键列表（JSON 常量，运行时按模块 + 常量池下标缓存）随指令编码，只压入属性值；属性仍按 CreateDataProperty 语义依序定义，重复键 / 数字键 / 属性顺序 / `__proto__` 与计算键等回退路径保持原语义，标量替换同步支持新指令。
- 新增 `SET_PROPERTY_CONST2_LOCAL`（473，`slot,const,const`）：融合 `store-const-local key; store-const-local value; set-property-local`（`this.label = "sq"` / `o.n = 0` 形态），键与值常量直接随指令编码；严格帧快路径、私有键校验与空值 / 原始值接收者语义不变。
- 程序计划新增寄存器式 mini 指令 `assign`、`binary-local`、`binary-const-local`、`accum-nested`、`accum-nested-const`、`accum-nested3`：循环体翻译后做精确形状窥孔压缩，把 `s += a + b`、`s += a + b + c`、`s = s + (i + 1)`、`s = a & i` 等栈机小序列合成单条指令，读槽 / 运算 / 写槽顺序、TDZ / const 写保护与字符串 / BigInt / valueOf 求值顺序保持不变。
- 新增指令追加在末尾，不改变既有编号与解码兼容性。
