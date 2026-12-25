---
"byteveil": patch
"@byteveil/core": patch
"@byteveil/plugin": patch
---

for-of 循环头跳过迭代器临时槽的 TDZ 检查

- 编译期证明 `ITERATOR_NEXT` 的迭代器与 `next` 两个临时槽在循环前置块已初始化且循环内不再改写后，发射无检查变体 `ITERATOR_NEXT_UNCHECKED`；运行时直接读取 `cell.value`，每轮省去两次 `initialized` 检查。无法证明的场景保留原指令与检查。
- 数组快速路径不再读取 `next` 槽（只读其操作数下标），字节码格式版本升至 24。
