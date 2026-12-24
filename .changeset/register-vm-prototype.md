---
"byteveil": minor
"@byteveil/core": minor
---

新增寄存器式 VM 原型后端（advanced 入口导出）：显式寄存器指令、跨块边界寄存器搬运、模块序列化与解释器。当前覆盖基础算术、绑定、属性/字面量、宿主调用与寄存器函数递归，并补齐生成器 / async / await、using / await using、全局与模块桥接、类与私有成员（含静态私有成员、访问器与 `super` 读写）、`new.target`、模板缓存与带标签模板、`__proto__` 字面量、展开解构、迭代协议；同时加入 FeedbackVector 调用点内联缓存、属性 IC、二进制类型反馈、指令宽度静态校验与 v18 紧凑二进制容器原型（操作数 u16）。旧编译器发射的 IR 指令均已支持，默认编译仍走现有栈式后端。

- 修正生成器 `return()` 语义：完成信号跳过 catch、沿异常表进入 finally（含嵌套 finally），支持 finally 中 `yield` 与 `yield*` 委托转发；异步生成器 `return()` 会等待参数并执行 finally。
- `arguments` 对齐为类数组对象：非严格简单参数列表下与形参双向映射，严格模式毒化 `callee`；非严格函数调用补齐 `this` 绑定（null/undefined 指向全局对象、原始值装箱）。
- 支持宿主 `new` / `Reflect.construct` 直接构造 VM 类对象（含派生类与 `new.target` 传播）。
- 反馈向量支持单态 → 多态 → 超多态降级、构造调用点反馈、模块级默认复用及 `stats()` / `clearCaches()` / `reset()`；`validateRegModule` 支持可选 Opcode 白名单校验以支撑按模块裁剪。
- v18 二进制容器编码前校验模块结构，解码时检查计数边界、异常种类、截断与尾随字节并复核指令结构；指令操作数统一扩为 16 位，单函数寄存器、槽位与参数计数不再受 255 上限限制。
- 对齐剩余语义近似：私有品牌按每次类求值作用域隔离并严格校验（含静态私有成员与 `#x in`）、`Reflect.construct` / `new.target` / `super()` 组合、数组/字符串迭代器快速路径、`using` 释放异常 `SuppressedError` 折叠与循环控制流配合、全局词法跨执行器共享及 `refresh-binding` 多层闭包；同步新指令宽度表与操作数校验。
- 差分测试补齐默认参数与解构报错时机、嵌套闭包、try/finally、生成器 return/throw、async reject、using 多资源释放、静态私有成员、访问器与 super 读写边界；同时修正解构 `next()` 抛错时错误关闭迭代器、迭代器结果非对象未抛 TypeError、以及 `using` 折叠的 `SuppressedError` 消息与原生不一致的问题。
- `FeedbackVector` 新增可安全验证的 `GET_PROP_CONST` / `SET_PROP` 属性内联缓存：仅对 VM 创建的非 Proxy 对象启用，命中前校验自有数据描述符与原型，getter / Proxy / 原型链或描述符变化时回退通用路径；补充命中、清除与品牌代次失效统计。
- `FeedbackVector` 新增二进制运算类型反馈与数字-数字快速路径：记录左右操作数、结果类型与命中 / 回退次数，非数字、BigInt、字符串与对象运算保留通用 coercion 语义；`clearCaches()` 清除快速路径状态。
- 修正对象字面量方法与类方法的 `[[HomeObject]]` 语义：方法与访问器记录定义时的 home（对象字面量 / 类原型 / 类句柄），`super` 基对象按当前原型现算；把方法借给其它接收者或修改定义对象原型时，行为与原生一致。
