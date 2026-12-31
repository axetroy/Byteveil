---
"byteveil": patch
"@byteveil/core": patch
---

AOT 高级语法优化（三）：可选链 / 空值合并超级指令、迭代器 for-of 累加计划与 for-in / 类构造优化

- 新增 `OPTIONAL_GET_PROPERTY_CONST`（474，`slot,slot,const`）与 `NULLISH_SELECT_LOCAL`（475，`slot,const`）：把 `?.` / `??` 的判空菱形（`cmp-local-const == null` + 空值块 + 属性读取 / 常量回退块）在 IR 层折成超级指令，省去每步条件跳转与分支块内指令分发；`a?.b?.c` 链式访问逐步融合，基值 nullish 时不读取属性，保留 getter 次数、Proxy、私有键校验、valueOf 不转换与 TDZ / const 写保护顺序。
- 程序计划新增 mini 指令 `get-property`、`optional-get`、`nullish-select`，循环体内链式可选访问 + 空值合并整段编成单条 `LOOP_PLAN`；为保持其他程序计划场景的代码布局，新 mini 指令放在程序执行器的稀疏辅助分派中。
- `LOOP_PLAN` 新增 kind 8（迭代器协议 for-of 累加计划）：把慢路径 `iterator-next-slow-branch` + 写循环变量 + `init-binding` / `accum-local` 整段循环融合成一条计划，保留 next getter 只读一次、done / value 求值顺序、next / 结果对象异常不触发 IteratorClose、循环体累加抛错时按 throw 完成关闭迭代器并吞掉关闭错误的语义。
- `for-in` 键快照改用原生 `for...in` 收集，枚举顺序、原型链遮蔽与 Proxy 陷阱与规范一致且省去逐键描述符对象与 Set 分配。
- 仅以 `super()` 构造调用使用父类的派生类可跳过品牌（静态 `super.prop` 仍保留动态基对象刷新所需品牌）；`CALL_METHOD_CONST` / `DUP_GET_PROPERTY_CONST` 增加非私有键直接读取快路径，`addBrand` 先判可扩展性再查品牌私有元素。
- 新增 `optional-chain-fusion.test.ts` 与 `iterator-for-of-plan.test.ts`，并更新相关循环计划 / 迭代器 / 无品牌类 / for-in 测试。
