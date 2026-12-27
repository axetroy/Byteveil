---
"byteveil": patch
"@byteveil/core": patch
---

空 dispose 且未引用绑定的 using 声明编译期折叠

- 同步 `using x = { [Symbol.dispose]() {} }`（含箭头形式、单个未引用非捕获绑定）编译为运行时守卫加空操作：全局 Symbol 与 `Symbol.dispose` 未被改写时跳过资源对象构造、方法创建与释放调用
- 守卫不满足（全局 Symbol 被改写、词法遮蔽、自定义全局对象等）时走原 using 路径，释放语义与异常保持一致；非空 dispose、引用绑定与 await using 保持原路径
- 新增 `IS_INTRINSIC_SYMBOL_DISPOSE` 指令，`using-resource` 场景微基准从 1065ms 降至 144ms
