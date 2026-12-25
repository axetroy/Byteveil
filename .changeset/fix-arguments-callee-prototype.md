---
"byteveil": patch
"@byteveil/core": patch
---

修复宿主污染 `Object.prototype.callee` 时 arguments 对象创建失败

- 帧与 arguments 对象改用自有属性安装 `callee`，避免普通赋值沿原型链遇到只读属性或被 setter 劫持
- 修复 Test262 `arguments-object/10.6-13-a-1`；全集 17006 用例全部通过，性能基准无回退
