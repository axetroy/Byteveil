---
"@byteveil/core": patch
---

refactor(core)：按 AST 类别拆分 IR builder 与作用域分析

两个单体文件（`ir/builder.ts` 4973 行、`analysis/scope.ts` 2230 行）按职责切分到
子目录，入口文件只保留构造函数 / 入口方法与对外类型视图。

- 各层用继承链串起来，跨层的「向上调用」在基类末尾声明成 `abstract`
- 契约清单只收录真正被上层调用的方法（builder 9 个、scope 5 个），
  实现层漏写或签名漂移在编译期报错
- 纯机械搬运，行为不变：test262 与拆分前逐条一致
