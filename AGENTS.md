# AGENTS.md — Byteveil 仓库指南

本文件面向在本仓库中工作的 AI Agent 与开发者，说明项目结构、常用命令、代码与提交约定，以及当前进度。

## 1. 项目简介

Byteveil 是一个 JavaScript 字节码虚拟化 / 混淆引擎。它将受限的 JS 函数子集编译为自定义字节码，并嵌入一个基于栈的 VM Runtime，使受保护逻辑在自包含的 `.js` 文件中运行。目标是提高静态分析成本，**不提供密码学意义上的机密性**。完整架构见 [DESIGN.md](./DESIGN.md)。

## 2. 仓库结构

```text
Byteveil/
├── packages/
│   ├── core/            # @byteveil/core：编译器流水线、字节码与公共 API
│   │   └── src/
│   │       ├── frontend/    # 前端：Parser 适配器与 AST
│   │       │   ├── parser/  #   Parser 适配器与 AST 类型
│   │       │   └── ast/     #   遍历、指令注释
│   │       ├── analysis/    # 作用域 / 绑定 / 资格分析
│   │       ├── ir/          # 中间表示
│   │       ├── bytecode/    # 指令集数值层 / 语义层、序列化、解码、反汇编
│   │       ├── obfuscate/   # 宿主绑定桥接、命名与重命名、模块体处理
│   │       ├── backend/     # 后端：执行桥接与产物拼装
│   │       │   ├── output/  #   源码补丁与打包
│   │       │   └── execute.ts #  编译产物 → 运行时执行桥接
│   │       ├── runtime/     # 运行时：加载器、环境帧、预解码
│   │       │   └── vm/      #   解释器核心与可选特性处理器
│   │       │       ├── interpreter.ts / runtime.ts / helpers.ts 等
│   │       │       └── features/ # classes / iterators / methods / resources 等
│   │       ├── diagnostics/ # 诊断与格式化
│   │       ├── runtime-entry.ts # 完整运行时入口（@byteveil/core/runtime）
│   │       └── *.ts         # compile / pipeline / obfuscate / advanced / index
│   ├── cli/             # byteveil：CLI 与公共 API 再导出
│   └── plugin/          # @byteveil/plugin：Vite / Rollup / Webpack 构建插件
├── tests/               # 跨包集成 / 差分 / 模糊测试 / fixtures / Test262 运行器
├── benchmarks/          # 性能基准与基线
├── docs/                # VitePress 文档站与语法支持矩阵
├── scripts/             # 内嵌运行时打包、分发门禁与基准辅助脚本
├── test262/             # TC39 Test262 子模块（无回退门禁的测试集）
└── DESIGN.md            # 架构设计基线
```

- 包管理器：pnpm（workspace）。内部包通过 `workspace:*` 互引。
- 对外主包：`byteveil`（含 `byteveil` 可执行命令），核心库：`@byteveil/core`，构建插件：`@byteveil/plugin`。
- 内嵌运行时由 `scripts/runtime-bundle.mjs`（`pnpm run bundle:runtime`）生成到
  `docs/.vitepress/theme/components/runtime-inline.js`，体积事实同批写入 `.json`；两者均为 gitignore 的生成物，
  由 `pnpm run check:runtime` 校验与源码一致。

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

约束：**开发与测试统一使用 Node.js 26**（测试用例使用 `using` / `await using`，低版本无法解析），
CI 只在 Node 26 上执行 `format → lint → typecheck → test → build → fuzz`，再跑 Test262 门禁。
发布产物的 `engines` 仍为 `node >= 20`，运行时本身不依赖新版本特性。

## 4. 代码与注释约定

- **新代码注释统一使用中文。** 注释解释“为什么”，而非复述“是什么”。
- 公共 API 与复杂逻辑需有注释；避免无意义注释。
- 保持与现有代码一致的命名与风格；改动需最小、向后兼容。
- 提交信息遵循 Conventional Commits（`feat:` / `fix:` / `chore:` / `docs:` / `test:` / `refactor:` 等），由 commitlint 校验。
- 提交前 husky + lint-staged 会自动执行 ESLint 与 Prettier。

## 5. 变更记录（Changesets）

**任何会改变发布产物的改动，都必须在同一个 PR 里附带 changeset。** 这是发布流水线的唯一输入，缺了它版本不会递增，改动也不会出现在 CHANGELOG 里。

必须写 changeset：

- `packages/*/src/**` 的实现、类型与公开 API 变更；
- 字节码格式、序列化 / 反序列化、运行时行为的变更；
- 改变用户可见行为的配置默认值（如插件默认只虚拟化标注函数）；
- 会影响产物内容的构建脚本改动。

无需 changeset：纯测试、注释、不改变对外行为的内部重构、`docs/` 与 README、CI / lint 等仓库基建。拿不准时按「会写 changeset」处理。

写法（二选一）：

```bash
pnpm changeset            # 交互式选择包与 bump 类型
pnpm changeset status     # 查看当前待发布内容
```

或手动在 `.changeset/` 新建一个 `.md`（文件名任意，不要与已有文件重名）：

```md
---
"byteveil": patch
"@byteveil/core": patch
"@byteveil/plugin": patch
---

一句话说明这次发布解决了什么

- 面向使用者的具体改动
- 必要时补充兼容性说明
```

约定：

- bump 类型：修复与内部优化用 `patch`；新增能力用 `minor`；当前处于 `0.x`，不兼容变更也用 `minor`，并在正文首行写清破坏点。
- 只列真正受影响的包。`byteveil` 是对外主包，`@byteveil/core` 或 `@byteveil/plugin` 的行为变更要一并列出。
- 正文写「改了什么、为什么、对使用者有什么影响」，不要写实现细节，也不要贴大段代码。
- **不要手改 `package.json` 的 `version` 或 `CHANGELOG.md`**：版本号、CHANGELOG 与 git tag 都由 `.github/workflows/release.yml` 生成。
- 发布流程：推送含 changeset 的提交到 `main` → CI 创建版本 PR → 合并后自动构建并发布到 npm（trusted publishing）。

## 6. 测试约定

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

## 7. 当前进度

编译流水线、VM Runtime、CLI、构建插件和性能基准均已落地。当前支持范围见
[docs/guide/supported-syntax.md](docs/guide/supported-syntax.md)，后续方向见
[ROADMAP.md](./ROADMAP.md)。

## 8. 关键原则（摘自 DESIGN.md）

1. 语义正确优先于混淆强度；无法证明的语法应拒绝或回退。
2. 选择性虚拟化优先于全量虚拟化。
3. 前端可替换：核心 IR 不依赖 Acorn 节点类型。
4. Runtime 最小化、输出自包含。
5. 可反汇编、可差分测试；开发构建保留诊断，发布构建再裁剪。
6. `Parser 能解析 ≠ VM 能正确执行`，两者状态分别维护。

## 9. 运行时约束

- **VM Runtime 与编译产物均不得依赖动态代码执行**（`eval` / `new Function`）：严格 CSP（`no-unsafe-eval`）下语义必须与常规环境一致。
- 宿主词法绑定由产物在模块作用域静态生成访问器（`hostLexicalBridge`）；脚本 / IIFE 产物的非严格 `arguments` 由静态工厂提供，运行时自身不得依赖 Node.js / 浏览器 API：只读 `arguments` 由编译期分析走轻量对象，其余回退为纯 JS 等价对象。不要以动态求值或宿主 API 作为回退路径。
- 改动运行时或产物拼装后，运行 `pnpm exec vitest run packages/core/test/csp-safe.test.ts` 验证动态代码禁用下的行为。
