---
"byteveil": patch
"@byteveil/core": patch
---

打通已存在但编译器从不发射的返回 / 局部常量算术融合指令，并让它们兼容平坦帧

- 编译期在同一基本块内把 `PUSH_CONST; RETURN` / `LOAD_LOCAL; RETURN` 收敛为 `RETURN_CONST` / `RETURN_LOCAL`，把 `LOAD_LOCAL; <OP>_CONST` 收敛为 `LOAD_LOCAL_*_CONST`，省去一次压栈与分发
- `RETURN_CONST` / `RETURN_LOCAL` / `LOAD_LOCAL_*_CONST` 可直接用于平坦帧函数：`RETURN_LOCAL` 与五个局部常量算术指令按环境类型读取槽位（裸值数组或 Cell），这些函数的平坦帧资格不再被专用指令挡住
- 类构造器（含派生类）不参与返回融合，构造器返回替换与抛错语义保持不变
