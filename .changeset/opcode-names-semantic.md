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
**编号随之按分组顺序重新连续分配**（0–196，无空洞），不再是历史上追加形成的编号。
名字只存在于编译与工具侧、不进产物，因此不必为体积牺牲可读性。

破坏性变更（格式层）：字节码的逻辑 Opcode 编号已改，**此前发布的裸字节码产物不再
兼容**，需要用本版本重新编译。操作数形状与运行时语义未变；分发表、布局表、特性
处理器、快照与文档中的编号引用已全部同步更新，Test262 门禁无回退。

迁移方式：使用 `OP.<旧名>` 的代码换成对应新键；依赖 `opcodeName()` 返回字符串或
硬编码逻辑编号做判断的代码需同步更新。
