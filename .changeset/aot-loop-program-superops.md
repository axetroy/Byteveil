---
"byteveil": patch
"@byteveil/core": patch
---

AOT 循环程序计划：超级指令压缩、属性写入与 break 支持

- 对象展开 / 模板字符串 / 常量左叶赋值等循环体进一步压缩成单条 mini 指令（`accum-nested-deep`、`accum-nested-left-const`、`binary-const-left-local`），仅在临时槽的全部读取都落在匹配窗口内时省略临时槽写回；对象展开与模板字符串累加循环的产物字节数分别减少约 9% / 8%，VM 耗时分别下降约 45% / 20%
- 程序计划支持属性写入与属性复合赋值（`obj[key] = v`、`o.x = v`、`o.x += v` 等），以及 `?.` 判空读取临时槽直通，循环写对象 / 数组的计数循环与 for-of 循环体可进入单条 `LOOP_PLAN` 执行
- 程序计划支持计数循环体内的 `break`：条件为真时直接跳出整段循环，不执行隐式索引步进、不再读取循环上界，外层索引与异常语义与原生一致
- 新增 `loop-program-superops.test.ts` 覆盖新指令形状、valueOf / getter / setter / TDZ / 严格模式抛错顺序、迭代器篡改、Cell 帧、常量池扰动与序列化往返
- 修复布局阶段裁掉末尾多余跳转后遗留的悬空标签：条件跳转目标正确落到程序末尾，不再产生空目标导致 for-in 程序计划无限循环；IR 验证器新增程序内跳转目标合法性检查
