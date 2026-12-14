---
"@byteveil/core": minor
"byteveil": minor
---

破坏性变更：`OP` 常量键改为语义化的完整英文名，反汇编输出随之更易读。

原先不少指令名依赖缩写，读到字符串也猜不出语义：`USHR`、`CMP_SEQ_LOCALS_SHORT`、
`MARK_TDZ`、`LOAD_UP`、`ADD_ACCUM_LOCAL` 等。这次统一展开：

- 位运算与比较：`USHR` → `SHIFT_RIGHT_UNSIGNED`，`SHL/SHR` → `SHIFT_LEFT/SHIFT_RIGHT`，
  `BIT_NOT` → `BITWISE_NOT`，`NEG` → `NEGATE`；`STRICT_EQ` → `EQUAL_STRICT`，
  `EQ/NEQ` → `EQUAL_LOOSE/NOT_EQUAL_LOOSE`，`CMP_SEQ_*` → `CMP_STRICT_EQUAL_*`，
  `CMP_SNE_*` → `CMP_STRICT_NOT_EQUAL_*`。
- 其余缩写：`GET_PROP` → `GET_PROPERTY`，`LOAD_UP` → `LOAD_UPVALUE`，
  `LOAD_LOCAL2` → `LOAD_LOCAL_PAIR`，`MARK_TDZ` → `MARK_TEMPORAL_DEAD_ZONE`，
  `ACCUM` → `ACCUMULATE`，`PRIV` → `PRIVATE` 等。

每条指令同时补上中文注释，说明栈效应与容易踩坑的边界。`OP` 表按语义分组重排
（栈 / 局部变量 / 绑定 / 全局 / 属性 / 算术 / 比较跳转 / 类 / 迭代器 / 融合指令等），
组内按编号升序；编号本身未变，已发布产物不受影响。名字只存在于编译与工具侧、
不进产物，因此不必为体积牺牲可读性。

字节码编号、操作数形状与运行时行为均未改变，已发布的产物仍可正常解码。迁移方式：
使用 `OP.<旧名>` 的代码换成对应新键；依赖 `opcodeName()` 返回字符串做判断的代码
需同步更新。
