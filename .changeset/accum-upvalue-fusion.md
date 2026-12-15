---
"@byteveil/core": minor
---

编译器新增上值累加融合：闭包内对捕获变量的 `+=` 从四条指令压到一条。

- `local += x`（上值 + 局部）融合为 `ADD_ACCUMULATE_UPVALUE_LOCAL`。
- `total += local`（同深度的两个上值）融合为 `ADD_ACCUMULATE_UPVALUE_UPVALUE`。

运行时按展开形态逐项保留求值顺序（先读旧值，再算右值可能触发 `valueOf`，最后做写保护检查），差分测试覆盖多闭包隔离、嵌套闭包与副作用顺序。closure-capture 基准 vm 耗时不回退并略有改善。
