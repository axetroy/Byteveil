---
"byteveil": patch
"@byteveil/core": patch
---

削减 `optional-chain` 与 `array-iteration` 热循环的指令分发次数。

- 槽位-常量比较分支融合扩展到相等比较（`==` / `!=` / `===` / `!==`），并支持 `?.` / `??` 的 `dup; store-local t; push-const k; binary op; branch` 短路形态；平坦帧新增对应的无保护短跳变体。
- 临时槽位的自拷贝（`copy-local t t`）不再发射字节码。
- `for…of` 快路径直接把栈顶迭代值赋给循环目标，去掉每轮多余的临时槽存储与装载。
- 语义与展开形态一致：保留 TDZ 检查、写保护检查、用户 `valueOf` / `toString` 调用顺序与异常时机。
