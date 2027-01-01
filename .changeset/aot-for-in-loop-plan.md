---
"byteveil": patch
"@byteveil/core": patch
---

AOT 循环计划支持 for-in 循环

- 新增 `LOOP_PLAN` kind 12（`for-in`），将简单 `for-in` 循环（快照键数组扫描 + 键绑定初始化 + 循环体）融合为单条计划，循环体支持简单条件分支。
- 运行时保持 for-in 键快照、删除键、原型链、TDZ、`const` 写保护与 throw 顺序语义；复杂循环体（调用、属性写入、break/continue 等）继续走展开路径。
- for-in 基准场景独立进程 A/B 无稳定回退。
