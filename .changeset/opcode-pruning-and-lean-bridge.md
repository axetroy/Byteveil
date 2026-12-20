---
"@byteveil/core": minor
"byteveil": minor
---

新增产物 Opcode 并集与精简运行时支持，并压缩递归函数的宿主桥接

- `obfuscate()` 现在返回 `usedOpcodes`（本次产物实际使用的逻辑 Opcode 并集），
  供构建期按模块生成精简运行时；`createRuntime()` 新增可选 `supportedOpcodes`
  白名单，在创建期拒绝白名单外的字节码，而不是等执行到中途才失败。默认运行时
  行为不变。
- 自引用函数名（递归）的宿主桥接改为只读的 getter-only 形态，省去完整 accessor
  样板；这类产物体积实测减少约 53%，同时保持 `delete name` 返回 false 的原生语义。
- 编译期把「不支持语法」与「动态代码」两次 AST 遍历合并为一次；源码补丁改为
  升序一次 join，避免大量编辑时的重复前缀拷贝。
- 新增构建期原型 `scripts/generate-runtime.mjs`：按 Opcode 并集生成精简运行时，
  实测 113 KB → 46 KB（gzip 20.7 KB → 12.9 KB），递归产物可据此运行在自包含文件中。
