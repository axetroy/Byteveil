---
"byteveil": patch
"@byteveil/core": patch
---

按基准优化建议实施五项核心改进

- 编译器不再在运行时做反射来设置函数名：编译期直接设置名称，计算键路径新增 `SET_FUNCTION_NAME_KEY`，对象字面量展开在编译期扁平化；新增 `COPY_DATA_PROPERTIES_TO`
- 数组展开新增快速迭代路径（`SPREAD_NEXT` / `NEW_BARE_ARRAY` / `FINALIZE_ARRAY` 与精简的 BareArray 原型）
- 调用与函数体开销降低：`mark-tdz` 去重、新增初始化指令融合（`init-const-binding` / `init-local-binding` / `init-undefined-binding`）、顶层 const 箭头函数内联、全局函数名表改为无原型对象并直读
- 累加器/循环优化：空值合并编译为 `NULLISH_SELECT`、位运算常量融合指令（`BITWISE_*_CONST` / `SHIFT_*_CONST`）、简单循环不变量空值合并外提
- 运行时加载期预解码：一次性把 u8 紧凑操作数展开为 u16、短跳转保持短形态（越界时整体回退），热路径统一走 `operandWidth===2` 的内联直读分支
