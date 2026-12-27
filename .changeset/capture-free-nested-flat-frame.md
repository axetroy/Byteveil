---
"@byteveil/core": minor
---

perf(core): 无捕获嵌套函数不再阻挡平坦帧与绑定保护消除

编译期递归检查函数体内 `MAKE_CLOSURE` 的整个嵌套后代子树是否均不捕获外层绑定（含三级嵌套中孙函数捕获祖父的情形）；若全部无捕获，本帧环境不会被闭包持有，置位 `captureFreeNested`（2048）并允许 `lexicalGuardsRemovable` 继续做 must-initialized 证明，同时把 `MAKE_CLOSURE` / `SET_FUNCTION_NAME` 纳入平坦帧安全指令。典型无捕获箭头函数循环（`arrow-fn`）进入裸值数组帧，省去每轮 Cell 解引用与保护检查；仍捕获外层或孙函数捕获祖父的闭包保持受保护路径。
