---
"byteveil": patch
"@byteveil/core": patch
---

单属性计算键方法对象字面量改用超指令

- 新增 `MAKE_OBJECT_METHOD`，一次完成计算键转换、方法命名创建与对象拼装
- 对象字面量的计算键求值顺序、方法名、Symbol 键与 `__proto__` 语义保持不变
