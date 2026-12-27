---
"byteveil": patch
"@byteveil/core": patch
---

局部对象 / 数组字面量非逃逸时标量替换

- 同一基本块内构造后仅以常量键读取、不逃逸的对象 / 数组字面量直接标量替换：去掉分配与属性读取，改为临时槽读写；数组展开以 `RESOLVE_ARRAY_SPREAD` 守卫保留迭代器篡改语义
- 新增 IR 阶段 `scalarizeLocalAggregates`，位于常量传播与指令融合之前；对象 / 数组字面量被返回、写入字段、动态键访问、方法读取、作为迭代源或跨分支读取时保持原语义
- 字节码格式版本升至 31，新增 `RESOLVE_ARRAY_SPREAD` 指令；差分测试覆盖标量化与回退场景
