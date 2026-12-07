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
│   │       ├── ir/          # 中间表示（M2+）
│   │       ├── backend/     # 后端：IR → 字节码 → 产物
│   │       │   ├── bytecode/#   指令集、序列化、反汇编（M1）
│   │       │   ├── output/  #   源码补丁与打包（M3）
│   │       │   └── execute.ts #  编译产物 → 运行时执行桥接
│   │       ├── runtime/     # 运行时（vm/：解释器核心 + vm/features/ 可选特性处理器）
│   │       ├── runtime-entry.ts      # 完整运行时入口（核心 + 全部特性）
│   │       ├── runtime-core-entry.ts # 精简运行时入口（仅核心）
│   │       └── diagnostics/ # 诊断与格式化
│   └── cli/             # byteveil：CLI 与公共 API 再导出
├── tests/               # 跨包集成 / 差分 / fixtures
├── benchmarks/          # 性能基准（后续里程碑）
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

## 6. 里程碑与当前进度

- **M0（已完成）**：项目骨架、Parser 适配器、`@virtualize`/`@native` 识别、函数发现、基础资格分析、诊断、CLI `list`。
- **M1（已完成）**：最小 VM 执行闭环——逻辑指令集、序列化 / 反序列化、反汇编器、栈式 VM，手写测试字节码并执行；含差分测试。
- **M2（已完成）**：受限 JS → 作用域分析 → 栈式 IR → 验证 → 字节码编译；支持算术/比较/逻辑、局部变量、if/while/for、返回、成员访问与调用（含递归），并接入差分测试。
- **M3（已完成）**：源码局部替换（不重叠范围编辑）+ 固定 VM Runtime 生成 + IIFE/ESM 自包含输出；`obfuscate()` 与 `byteveil build` 可用，Node 集成测试通过。
- **M4（已完成）**：对象 / 数组字面量、`this` 与方法调用、`typeof` / `void`、闭包与共享 Cell、`try/catch/finally`、默认 / rest / 解构参数、类与 `new`、ESM 模块边界、**`async/await`（生成器式挂起/恢复 + 任务调度器）**、`using` / `await using`（显式资源管理，块级隐式释放）。
- **M5（已完成）**：Opcode 随机化（种子化）、可复现构建（`--seed`）、常量池布局扰动、Runtime Feature 裁剪、指令融合（`*-CONST`）、构建插件（Vite / Rollup / Webpack，`@byteveil/plugin`）、性能基准（`pnpm run bench`）。

> **里程碑 M0–M5 全部完成。** 后续路线与回归策略（含只读 Test262 子模块、按 features.yml 分组的按需语法诊断）见 [ROADMAP.md](./ROADMAP.md)。

## 7. 关键原则（摘自 DESIGN.md）

1. 语义正确优先于混淆强度；无法证明的语法应拒绝或回退。
2. 选择性虚拟化优先于全量虚拟化。
3. 前端可替换：核心 IR 不依赖 Acorn 节点类型。
4. Runtime 最小化、输出自包含。
5. 可反汇编、可差分测试；开发构建保留诊断，发布构建再裁剪。
6. `Parser 能解析 ≠ VM 能正确执行`，两者状态分别维护。
