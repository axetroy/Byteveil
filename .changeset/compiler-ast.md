---
"@byteveil/core": minor
"byteveil": minor
---

编译器自有 AST：语法支持范围有了唯一真源，不支持的语法在解析边界就报错

- `frontend/ast/nodes.ts` 新增 CompilerAst 判别联合：字段名与 ESTree 一致，`type` 收窄为字面量，语句 / 表达式分派因此获得真类型收窄与 `default: assertNever` 穷尽检查（新增语法若忘了处理会先编译失败，而不是运行时抛 `unsupported expression`）
- `frontend/ast/check.ts` 新增支持集合校验：`SUPPORTED_NODE_TYPES` 由联合类型穷尽推导，编译入口在解析器边界校验目标函数子树，命中不受支持的节点类型时抛出携带 `BYV105` 诊断的 `ByteveilError`，区间指向该节点，可用 `formatDiagnostics` 渲染出插入符
- 行为变化：原先只在 IR builder 深处抛出的 `unsupported statement/expression`，现在提前到编译入口并带准确位置；`fallback: "native"` 下仍按 `BYV101` 回退原生
- 新增对外导出：`SUPPORTED_NODE_TYPES`、`assertSupportedAst`、`findUnsupportedNode`、`asStatement` / `asExpression` / `asPattern` / `asFunction` 与主要节点类型
- 不重建节点对象，按解析结果的引用校验，因此以节点为键的作用域分析查找不受影响
