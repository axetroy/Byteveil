---
"byteveil": patch
"@byteveil/core": patch
"@byteveil/plugin": patch
---

产物头部写入稳定标记，下游不再解析生成的变量名

- 新增导出 `PRODUCT_MARKER`（`/* byteveil:v1 */`）：改写过的产物以它开头
- 新增导出 `MISSING_RUNTIME_MARKER`：源码自带 `createRuntime` 绑定、产物没有初始化行时写入
- 构建插件改用这两个标记判断「已处理」与「缺少运行时」，不再正则匹配 `__byteveil` 与 `createRuntime`
- `inlineRuntimeRange()` 改用标记确认运行时段，去掉对包装变量名的形状校验
- 新增导出 `RUNTIME_MARKER`：运行时入口文件自带 `/* byteveil:runtime */`，构建插件据此跳过运行时自身，不再用 `import.meta.resolve` 与 realpath 推断安装目录
