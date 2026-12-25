---
"byteveil": patch
"@byteveil/core": patch
"@byteveil/plugin": patch
---

无私有名的类跳过品牌安装与登记，减少实例构造的 WeakMap 写入

- 编译器判定类子树内无私有名、无 `super`、无动态计算键 / `__bvP*` 键访问时，判定为「无需品牌」：跳过构造器入口的 `INIT_BRAND` 与类方法 / 访问器的 `SET_HANDLE_BRAND`，改用新的 `MAKE_CLASS_NO_BRAND` / `MAKE_DERIVED_CLASS_NO_BRAND` 指令
- 运行时据此跳过实例 / 类句柄的品牌登记与类私有名作用域登记，`new` 与 `super()` 构造不再为每个实例写 WeakMap；语义不变的类行为保持一致
- 字节码格式版本升至 22
- 基准实测（修改前 → 后）：`class-basic` 635.98 → 485.50 ms（0.76×）、`class-inherit` 862.79 → 735.72 ms（0.85×）；其余场景在噪声内，无回退
