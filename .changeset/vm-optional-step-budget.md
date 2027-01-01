---
"byteveil": patch
"@byteveil/core": patch
---

VM 指令步数上限改为可选配置

- 移除写死的 1,000,000 步默认上限：合法程序可以执行任意多步，不再把长时间运行的循环或 100,000 次尾调用误判为死循环（修复 8 个 Test262 TCO 用例回退）
- 新增 `maxSteps` 选项（`ExecuteOptions` / `CreateRuntimeOptions`）：宿主可显式传入指令预算，超过时抛错终止；fuzz runner 仍传入 1,000,000 步预算保持死循环防护
