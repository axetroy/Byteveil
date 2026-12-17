---
"@byteveil/core": patch
"byteveil": patch
---

模块体虚拟化中的顶层 `const` 写入改为运行期抛 `TypeError`，与原生模块语义一致。

此前声明之后可静态识别的 `const` 写入会在构建期以 `BYVM001` 拒绝，即使该写入位于从未调用的函数里。现在不再做这项构建期拦截：导出绑定经宿主桥接 setter、非导出绑定作为 VM 常量槽，都在真正执行写入时抛 `TypeError`；未走到的分支不再让构建失败。
