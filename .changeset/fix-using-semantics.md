---
"@byteveil/core": patch
"byteveil": patch
---

fix(core): 修正 using / await using 的释放时机与 realm 内建

- `await using` 的 Dispose 对 async-dispose 提示即使资源为空也要执行
  `Await(undefined)`，此前直接跳过导致后续语句仍留在同一 microtask；
- `for (using x of ...)` 现在每轮迭代创建独立绑定并单独释放，不再共用一个槽位、
  也不会拖到循环结束才释放；
- 补齐独立 realm 缺失的 `Symbol.dispose` / `Symbol.asyncDispose` 与
  `SuppressedError`，`using` 的释放协议在 `vm.createContext` 等新 realm 中可用；
- 只有 `default`（或空）的 `switch` 补上入口跳转，此前整段 switch 及其后续
  语句会被判为不可达而丢失；
- 严格模式对未声明标识符赋值按规范在 LHS 求值时就确定可解析性：未解析引用
  即使右值创建了同名属性也必须抛 ReferenceError。
