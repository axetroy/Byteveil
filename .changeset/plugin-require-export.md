---
"@byteveil/plugin": patch
---

修复 `require("@byteveil/plugin")` 因 exports 缺少默认条件而报 `ERR_PACKAGE_PATH_NOT_EXPORTED` 的问题，并修正文档链接与过时说明。
