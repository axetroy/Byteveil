---
"byteveil": patch
"@byteveil/core": patch
---

把动态键属性写入的多余临时槽搬运折叠进 `SET_PROPERTY_LOCAL`

- `a[i] = v` / `depths[target] = depth` 这类语句原本先做三次 `copy-local` 搬到临时槽再写入，现在直接引用原槽位，四次分发降为一次
- 临时槽还有其他读取（如赋值表达式结果）时不折叠，求值顺序、TDZ 检查与私有键写入语义保持不变
