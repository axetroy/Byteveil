---
"byteveil": patch
"@byteveil/core": patch
---

放宽平坦帧资格：带 let / const 的普通循环函数也能走 PLAIN 指令与裸值槽位

- 编译器新增 must-initialized 数据流分析，证明所有词法绑定在读写前均已初始化且 const 不存在声明外写入时，将函数标记为 constFree + tdzFree，从而进入平坦帧
- 运行时在原有局部槽指令内按环境形态走裸值分支（新增 `ADD_ACCUMULATE_MUL_LOCAL`、`ADD_ACCUMULATE_LOCAL_INDEX`、`CMP_LESS_THAN_LOCAL_PROP_SHORT`、`INC_CMP_LESS_THAN_LOCAL_PROP_SHORT`、`MUL_CONST_TO_ACC_AND_STORE` 等指令的平坦路径），不新增 opcode，避免表驱动分发开销
- 修复常量池重排未回填 `PLAIN_GET_PROPERTY_LOCAL_CONST` / `PLAIN_GET_PROPERTY_CONST_LOCAL` 常量索引的问题
- 基准实测（自适应多轮取最小值，HEAD → 新构建）：`arithmetic-sum` 0.86×、`array-sum` 0.89×、`nested-loop` 0.82×、`string-concat` 0.88×、`bitwise-ops` 0.87×、`exponentiation` 0.88×、`deep-recursion` 0.74×；未发现语义回退，Test262 保持 17006/17006
- 需要异常处理器、绑定刷新或嵌套闭包的词法绑定形态仍回退到受保护路径
