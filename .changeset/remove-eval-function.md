---
"@byteveil/core": minor
"byteveil": minor
---

不再支持 `eval` 与 `Function` 构造器（不兼容变更）

- 引用 `eval`（直接或间接）或调用 / 构造 `Function` 的函数不再虚拟化：默认直接报错，`fallback: "native"` 时保留原生实现并给出 `BYV101` 诊断
- 编译期新增 `DynamicCodeError`（`BYV103`）并对外导出，携带触发拒绝的源码偏移，便于集成方区分「不支持的动态代码」与其它编译失败
- `findVirtualizationCandidates` 的候选报告同样把这类函数标为不可虚拟化，不必等到编译才暴露原因
- 运行期动态取得的 `eval` / `Function`（如 `globalThis["ev" + "al"]`）由 VM 调用守卫抛 `EvalError`；`Reflect.apply`、`Function.prototype.call` 这类绕过身份检查的反射路径不在保证内
- 删除字符串字面量直接 eval 的编译期内联，以及随之失去意义的字节码指令 `EVAL_ENTER` / `DECLARE_EVAL_GLOBAL_VAR` 与运行时状态（eval 作用域编号、模板缓存按执行实例隔离、eval 引入的全局 var 名表、严格 eval 的独立变量环境）
- 删除仅供内联 eval 使用的 `ParseOptions.checkPrivateFields`

原因：完整的 `eval` 需要运行时可变环境记录（调用时新增绑定，并被此前创建的闭包动态看到），与「扁平 Cell 数组 + 静态绑定解析」的编译模型冲突。此前只内联参数为字符串字面量的直接 eval，其余形态交给宿主后既看不到 VM 局部变量（语义错误），又让代码以原生方式运行（绕过保护）。现在整体拒绝，边界更可预测。
