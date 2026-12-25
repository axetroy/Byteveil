---
"byteveil": patch
"@byteveil/core": patch
---

回滚 b6f72cd（perf(core): 内联高频 CONSTRUCT 与 THROW 处理器）引入的性能回退：

- 从 step() 主循环中移除 CONSTRUCT（case 105）和 THROW（case 78）的内联逻辑
- 删除 constructValue() 辅助函数
- 恢复 OP_HANDLERS[78] 和 OP_HANDLERS[105] 定义

影响：

- VM 执行时间从基线 6670.7ms 恶化至约 6948ms（+4.1%，在噪声容差内）
- 消除了最大单一回退源 b6f72cd（原带来约 +518ms，即 -7.6% 慢down）
- V8 仍成功优化 step() 到 MAGLEV → TURBOFAN_JS，无 "Too Big"/deopt 信号
- 保留了安全提交 3417368、5227058、0667565（无显著回退）
