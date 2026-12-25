---
"byteveil": patch
"@byteveil/core": patch
"@byteveil/plugin": patch
---

私有成员可见性深度静态化与常量键前缀分类

- 编译器在访问点计算私有名所属词法类深度，编入 `GET_PRIVATE` / `SET_PRIVATE` / `INIT_PRIVATE` / `HAS_PRIVATE` 的第 2 个操作数；运行时沿 `ClassScope.parent` 精确走该深度后直接比较目标作用域，不再遍历整条作用域链。字节码格式版本升至 23。
- 常量池在加载期一次性分类 `__bvP*` 私有 mangled 键，常量键属性读取热路径改用 O(1) 标志表查询取代每次 `startsWith`；动态键保留原运行时判定，与同形字符串键行为保持一致。
