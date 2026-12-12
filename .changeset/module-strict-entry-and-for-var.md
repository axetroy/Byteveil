---
"@byteveil/core": patch
"byteveil": patch
---

修复严格入口的 `this` 绑定与 for 头部 var 提升

- 生成调用包装器时，若目标函数是严格代码，包装器函数体也加 `"use strict"`，
  避免 `this` 在进入运行时前被替换成全局对象（`.call(undefined)` 现在保持
  undefined，符合模块顶层语义）。
- 分析器把 `for` / `for-in` / `for-of` 头部的 `var` 也提升到函数作用域。
  此前循环前的同名引用会被当作未声明标识符，`globalCode: false` 时直接抛
  ReferenceError。
