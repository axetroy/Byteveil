---
"byteveil": patch
"@byteveil/core": patch
---

重新启用 `obj[key]` 动态键属性读取融合（`GET_PROPERTY_LOCAL_DYNAMIC`）

- `load-local obj; load-local key; get-property` 合为一条指令，少两次分发且中间值不入栈
- 支持平坦帧（裸值数组）路径；`typeof base[key] === constant` 与二维索引比较等块尾融合保持原有形态
- 语义与原生一致（含 getter、键转换顺序、TDZ、私有键与异常）
