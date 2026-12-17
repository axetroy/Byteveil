---
"@byteveil/core": patch
"byteveil": patch
---

开启 `obfuscation`（或提供 `seed`）时对宿主桥接键名与读写回调里的宿主标识符编码：桥接调用传入的键名使用与常量池相同的种子异或掩码，回调里的标识符改用 Unicode 转义，桥接辅助函数在运行时解码键名；错误消息不再拼接明文键名。绑定仍是活访问器，读写、TDZ 与 const 写入语义不变；`seed` 为 0 时保持原有明文输出。
