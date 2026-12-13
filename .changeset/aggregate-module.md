---
"@byteveil/core": minor
"byteveil": minor
---

新增 `aggregate: "module"`：同一文件的多个虚拟化目标合并成一个模块与一份运行时

- 新增 `ir/relocate.ts`：把各目标（含嵌套闭包）的函数 id、用户绑定 id、临时绑定 id 与私有名 id 搬到互不重叠的编号空间，函数 id 连续且与函数表下标一致
- 新增 `compileFunctionNodes()`：多目标一次编译，共享常量池与函数表；返回每个目标在函数表中的下标，包装器据此调用
- `obfuscate` 新增 `aggregate` 选项（默认 `"function"`，行为不变）。设为 `"module"` 时 `createRuntime()` 只调用一次，产物里不再出现 N 份运行时实例与 N 次载荷解码
- 聚合失败自动退回逐个编译，保证 `fallback: "native"` 仍按函数粒度回退，失败者的 `BYV101` 诊断也不会丢
