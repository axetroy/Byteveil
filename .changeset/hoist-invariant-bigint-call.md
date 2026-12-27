---
"byteveil": patch
"@byteveil/core": patch
---

循环不变量纯内建 `BigInt(x)` 调用外提（循环版本化）

- 循环头条件含 `BigInt(x)` 且参数绑定循环内不变时，若循环体可证明为纯 bigint 运算（不执行用户代码），在前置块用 `CACHE_BIGINT_CALL` 守卫并缓存转换结果，循环复制一份快路径直接读缓存，慢路径保留原逐轮调用语义
- `CACHE_BIGINT_CALL` 通过属性描述符确认全局 `BigInt` 仍是宿主内建构造器的数据属性，不触发用户 accessor；全局被改写、参数为对象、转换抛错等情形自动回退，求值次数与异常行为与原生一致
- 新增 `CACHE_BIGINT_CALL` 指令（双槽位），`bigint-ops` 微基准从 151ms 降至 26ms，接近手写外提的 22ms；新增差分测试覆盖改写全局、accessor、对象参数、抛错与回退形态
