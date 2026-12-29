---
"byteveil": patch
"@byteveil/core": patch
---

模板对象缓存由 Map 改为按站点常量索引的裸数组

`LOAD_TEMPLATE_CACHE` / `STORE_TEMPLATE_CACHE` 直接读写数组下标，去掉 Map 哈希查找；使用裸数组避免触发 `Object.prototype` 上的数字 setter。模板对象跨调用共享与 `raw` 语义不变。
