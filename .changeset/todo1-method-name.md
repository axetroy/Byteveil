---
"byteveil": patch
"@byteveil/core": patch
---

方法 / 访问器创建时直接写入最终名称

- 对象字面量与类的静态键方法、访问器不再在创建后额外改名，创建句柄时即带最终 `name`
- 计算键方法与私有方法继续在创建时一次成型，减少热路径上的 `Object.defineProperty` 调用
