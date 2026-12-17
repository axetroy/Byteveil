---
"@byteveil/core": patch
"byteveil": patch
---

常量池字符串默认按种子异或编码，避免产物中出现明文变量名、字符串字面量与函数名。

启用 `obfuscation` 选项后，字节码常量池中的字符串会按种子异或编码（seed 与 opcode 随机化共享同一份，容器头部已下发）。解码在运行时 `decode` 端自动完成，对调用方透明。未启用 `obfuscation` 时产物不变，与既有行为向后兼容。

同时移除产物中的 `@virtualize` / `@virtualize-file` 指令注释，避免泄露哪些函数/模块被选中虚拟化。
