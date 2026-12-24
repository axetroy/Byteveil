---
"byteveil": patch
"@byteveil/core": patch
---

修正寄存器式 VM 的类构造器与私有成员解析：

- 类存在私有方法/访问器但没有实例字段时，不再丢弃显式构造器体，修复 `async * #m()` 等私有异步生成器在构造器内的行为。
- 读取私有 mangled 成员时回退到接收者品牌（类原型 / 类句柄），使 `super()` 返回的 return-override 实例能解析私有方法与访问器。
