---
"byteveil": patch
"@byteveil/core": patch
---

修复运行时构建与零参数方法句柄的品牌传递

- 修正 `using` 资源缺少 dispose 方法时的错误提示对 symbol 的拼接，恢复 TypeScript 构建通过
- 零参数快速路径的方法句柄调用时读取 `fn.brand`，保证 `SET_HANDLE_BRAND` 就地补写品牌后仍能正确访问私有字段
