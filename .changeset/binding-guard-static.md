---
"byteveil": patch
"@byteveil/core": patch
---

绑定保护检查静态化：编译期为可证明安全的函数生成无保护字节码指令，并为叶子函数启用平坦帧

- 编译器扫描函数 IR 中的 mark-const / mark-tdz / init-fn-name / refresh-binding，写入函数 flags 第 256 / 512 位（constFree / tdzFree）
- 同时满足闭合条件且全部指令可安全改写的函数会进一步标记 flatEnvironment（第 1024 位）：把本地槽读写、比较、属性读取等改写为 PLAIN_* 指令，运行时直接用裸值数组作为帧环境，省去逐槽 Cell 分配与 Cell 属性保护检查
- 字节码格式升级到 v17（函数 flags 改为 varUint），旧产物需重新编译
