# AGENTS.md — Byteveil 仓库指南

本文件面向在本仓库中工作的 AI Agent 与开发者，说明项目结构、常用命令、代码与提交约定，以及当前进度。

## 1. 项目简介

Byteveil 是一个 JavaScript 字节码虚拟化 / 混淆引擎。它将受限的 JS 函数子集编译为自定义字节码，并嵌入一个基于栈的 VM Runtime，使受保护逻辑在自包含的 `.js` 文件中运行。目标是提高静态分析成本，**不提供密码学意义上的机密性**。完整架构见 [DESIGN.md](./DESIGN.md)。

## 2. 仓库结构

```text
Byteveil/
├── packages/
│   ├── core/            # @byteveil/core：编译器流水线与公共 API
│   │   └── src/
│   │       ├── frontend/    # 前端：Parser 适配器与 AST
│   │       │   ├── parser/  #   Parser 适配器与 AST 类型
│   │       │   └── ast/     #   遍历、指令注释
│   │       ├── analysis/    # 作用域 / 绑定 / 资格分析
│   │       ├── ir/          # 中间表示
│   │       ├── backend/     # 后端：IR → 字节码 → 产物
│   │       │   ├── bytecode/#   指令集、序列化、反汇编
│   │       │   ├── output/  #   源码补丁与打包
│   │       │   └── execute.ts #  编译产物 → 运行时执行桥接
│   │       ├── runtime/     # 运行时（vm/：解释器核心 + vm/features/ 可选特性处理器）
│   │       ├── runtime-entry.ts      # 完整运行时入口（核心 + 全部特性）
│   │       ├── runtime-core-entry.ts # 精简运行时入口（仅核心）
│   │       └── diagnostics/ # 诊断与格式化
│   └── cli/             # byteveil：CLI 与公共 API 再导出
├── tests/               # 跨包集成 / 差分 / fixtures
├── benchmarks/          # 性能基准
├── docs/                # 附加文档
└── DESIGN.md            # 架构设计基线
```

- 包管理器：pnpm（workspace）。内部包通过 `workspace:*` 互引。
- 对外主包：`byteveil`（含 `byteveil` 可执行命令），核心库：`@byteveil/core`。

## 3. 常用命令

```bash
pnpm install            # 安装依赖
pnpm run build          # 拓扑顺序构建所有包
pnpm run typecheck      # 类型检查（不产出）
pnpm run lint           # ESLint
pnpm run lint:fix       # ESLint 自动修复
pnpm run format         # Prettier 写入
pnpm run format:check   # Prettier 校验（CI）
pnpm run test           # Vitest
pnpm run test:coverage  # Vitest + V8 覆盖率
pnpm run release        # 构建并通过 Changesets 发布
```

约束：Node.js >= 20。CI 在 Node 20 / 22 / 24 上执行 `format → lint → typecheck → test → build`。

## 4. 代码与注释约定

- **新代码注释统一使用中文。** 注释解释“为什么”，而非复述“是什么”。
- 公共 API 与复杂逻辑需有注释；避免无意义注释。
- 保持与现有代码一致的命名与风格；改动需最小、向后兼容。
- 提交信息遵循 Conventional Commits（`feat:` / `fix:` / `chore:` / `docs:` / `test:` / `refactor:` 等），由 commitlint 校验。
- 提交前 husky + lint-staged 会自动执行 ESLint 与 Prettier。

## 5. 测试约定

- 单元测试放在 `packages/<pkg>/test/*.test.ts`。
- 跨包 / 集成 / 差分测试放在根 `tests/`。
- 差分测试需对比“原生 JS 执行”与“VM 执行”的返回值、异常与副作用，不能只比较 JSON。
- 新增语法或 VM 能力前，先更新支持矩阵（Supported / Experimental / Unsupported），再实现并补差分测试。
- 按 ECMAScript 版本的语法支持矩阵见 [docs/guide/supported-syntax.md](docs/guide/supported-syntax.md)。
- 修改 `packages/core` 核心实现（尤其是 VM Runtime、字节码编译器、序列化器）前，先运行 Test262 无回退检查，确保 pass 数不回落：
  ```bash
  pnpm run build
  node tests/test262/runner.mjs --baseline tests/test262/baseline.json
  ```
  若检测到 `[REGRESSION]`，应先修复回退，或在确认变更是预期的语义收缩后，手动运行 `node tests/test262/runner.mjs --update-baseline tests/test262/baseline.json` 更新基线并通过 PR 提交。

## 6. 当前进度

编译流水线、VM Runtime、CLI、构建插件和性能基准均已落地。当前支持范围见
[docs/guide/supported-syntax.md](docs/guide/supported-syntax.md)，后续方向见
[ROADMAP.md](./ROADMAP.md)。

## 7. 关键原则（摘自 DESIGN.md）

1. 语义正确优先于混淆强度；无法证明的语法应拒绝或回退。
2. 选择性虚拟化优先于全量虚拟化。
3. 前端可替换：核心 IR 不依赖 Acorn 节点类型。
4. Runtime 最小化、输出自包含。
5. 可反汇编、可差分测试；开发构建保留诊断，发布构建再裁剪。
6. `Parser 能解析 ≠ VM 能正确执行`，两者状态分别维护。
