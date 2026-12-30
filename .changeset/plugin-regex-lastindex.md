---
"@byteveil/plugin": patch
---

修复 `include` / `exclude` 正则带 `g` 或 `y` 标志时命中结果交替的问题，匹配前统一重置 `lastIndex`；同时把转换缓存改为按最近使用顺序淘汰。
