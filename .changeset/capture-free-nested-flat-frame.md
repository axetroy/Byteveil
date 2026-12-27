---
"@byteveil/core": minor
---

perf(core): 无捕获嵌套函数不再阻挡平坦帧与绑定保护消除

编译期检查函数体内 `MAKE_CLOSURE` 的目标函数是否全部不捕获外层绑定；若全部无捕获，本帧环境不会被闭包持有，清除 `hasNestedFunction`（128）并允许 `lexicalGuardsRemovable` 继续做 must-initialized 证明，同时把 `MAKE_CLOSURE` / `SET_FUNCTION_NAME` 纳入平坦帧安全指令。典型无捕获箭头函数循环（`arrow-fn`）进入裸值数组帧，省去每轮 Cell 解引用与保护检查；仍捕获外层的闭包保持受保护路径。
