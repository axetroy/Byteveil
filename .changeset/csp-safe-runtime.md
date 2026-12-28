---
"@byteveil/core": minor
"byteveil": minor
---

运行时不再依赖 `eval` / `new Function`，严格 CSP（禁止 unsafe-eval）下语义不变

- 编译产物静态生成宿主全局词法访问器与非严格 arguments 工厂，运行时只回调这些静态代码；宿主顶层 `let` / `const` / `class` 的读写语义保持不变。
- 移除运行时内的 `eval` / `new Function`：arguments 构造改为静态严格工厂 + 产物注入的 sloppy 工厂，位运算链计划改为等价解释器。
- 未注入静态桥接（直接 `import { createRuntime }`）时按普通全局属性语义降级；ES module 恒严格，arguments 退回等价对象，语义不变。
- Test262 全量通过（17006/17006），基准整体持平。
