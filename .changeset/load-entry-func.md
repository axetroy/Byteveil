---
"@byteveil/core": minor
---

perf(core): 入口函数名读取专化为 `LOAD_ENTRY_FUNC`

`LOAD_GLOBAL` 命中模块入口函数名（典型是顶层函数的递归自调用）时，运行时原需逐次走全局词法环境查询、`nameToFunc` 字典查找与句柄缓存 Map 读取。编译期在名字等于入口函数名且入口不是命名函数表达式时改发 `LOAD_ENTRY_FUNC`（无操作数）：

- realm 无全局词法环境时直接压入缓存的入口函数句柄，省去每轮多次查表；
- 存在全局词法环境时按共享版本号确认入口名未被遮蔽，遮蔽或处于 TDZ 时返回与 `LOAD_GLOBAL` 一致的结果；
- 对非标准全局词法环境保留完整 `LOAD_GLOBAL` 回退路径。宿主改写 `globalThis[入口名]` 本就不被原 `LOAD_GLOBAL` 观察，语义无新增差异。

字节码格式版本升至 30；递归场景（`recursive-fib`、`deep-recursion`）实测改善，其余基准无回退。
