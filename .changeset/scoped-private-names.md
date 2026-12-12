---
"@byteveil/core": patch
"byteveil": patch
---

私有成员运行时收敛到独立模块 `private.ts`，私有名身份改为按类求值区分

- 新增 `runtime/vm/private.ts`：私有名作用域（ClassScope）、私有字段槽、品牌
  校验的判定逻辑集中到一处；`features/class.ts` 的 5 个处理器只剩栈操作
- 私有名字符串身份从「源码位置（privId）」改为「哪一次类求值声明」：品牌对象
  （实例侧原型 / 静态侧类句柄）映射到 ClassScope，字段槽记录安装它的 ClassScope，
  读写时要求它在访问点的作用域链上，ClassScope.parent 即词法外层类
- 修复同一类体求值两次（工厂返回 class 等）时实例互相“认亲”的问题：
  `c1.f.call(c2)`、`#x in c2` 现在按规范抛 TypeError / 返回 false
- Test262：`privatefieldget-typeerror-4`、`privatefieldset-typeerror-4` 转为通过，
  pass 17069 → 17071，mismatch 8 → 6，无新增失败
- 顺带去掉 `GET_PRIV` / `SET_PRIV` 里访问器记录的读写分支（私有访问器早已改走
  mangled 属性键，这两支不可达）
- 异常处理器索引改用下标遍历：该表在用户代码执行中首次构建，用户删掉
  `Array.prototype[Symbol.iterator]` 时 `for...of` 会用宿主错误替换用户异常
- `runtime/core` 不含类特性，`private.ts` 被摇树剔除（min 56,422 B）
