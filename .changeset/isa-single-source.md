---
"@byteveil/core": patch
"byteveil": patch
---

指令表成为「某个 opcode 的实现在哪」的唯一真源，分发一致性改由脚本守护

- `OpcodeInfo` 新增 `owner` 标注（`core` / `resources` / `delegation` / `classes` / `iterators` / `methods`），`features.ts` 的特性 opcode 清单改由 `featureOpcodes()` 派生，删掉三处并列维护的硬编码列表
- `using` / `yield*` 的处理器虽在独立特性模块里，但属于语言控制流、任何运行时都必须带上，现在显式标注为 `resources` / `delegation`，不再混在「可选特性」里
- `scripts/check-dispatch.mjs` 从「内联与表驱动不相交」扩展为四项不变量：两者互斥、并集覆盖全部指令、内联编号必须是合法 opcode、处理器实际所在位置必须与归属标注一致（含特性目录）
- 新增 `isa-format` 快照测试，把「编号 → 名称 / 操作数种类 / 归属」钉成字节码格式契约，改号会在评审里显式暴露
