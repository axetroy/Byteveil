---
"@byteveil/core": patch
---

为方法分派虚调用消除准备基础设施：在 FunctionIR 中新增 `isClassMethod` 与 `owningClassConstructorId` 元数据（由 IR 构建期填充），并提供 `buildClassMethodTable` / `lookupClassMethod` 构建「类构造器 → 方法函数」映射表。本阶段不改变运行时行为。
