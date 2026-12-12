---
"@byteveil/core": patch
"byteveil": patch
---

修复复合赋值与自增自减对计算属性键重复做 ToPropertyKey 的问题

- `base[prop] += value`、`base[prop] &&= value`、`base[prop]++` 等读写同一引用的场景，现在先按规范顺序检查 base 是否为空，再把键转成 property key 并缓存，读取与写回复用同一个键，带 `toString` 副作用的键只转换一次
- 新增 PREPARE_REF_KEY 指令承载上述检查与转换，避免把类型转换提前到 base 检查之前而改变抛错顺序
- test262 语法层中相关用例全部通过；宿主 Node 尚未实现该规范语义时，VM 的正确行为不再被原生失败掩盖
