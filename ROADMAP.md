# Byteveil 路线图（ROADMAP）

本文件记录项目的长期方向、质量目标与执行方法。架构细节见 [DESIGN.md](./DESIGN.md)，
当前能力边界见 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)。

## 1. 愿景与定位

Byteveil 把受限的 JavaScript 函数子集编译成自定义字节码，并嵌入自包含的栈式 VM Runtime，
用**提高静态分析成本**的方式保护逻辑。它不提供密码学意义上的机密性，也不追求
「任何 JS 都能跑」——而是在**语义正确**的前提下选择性虚拟化。

由此得出两条不可让步的原则：

1. **语义正确优先于混淆强度**：跑不通的语法就拒绝或回退，不能产出错误结果。
2. **度量要诚实**：回归结论必须可复现、口径一致；任何通过率指标都必须同时报告忽略数。

## 2. 质量基线：Test262 语法层核验（按需诊断）

Test262 以**只读子模块**固定在 `test262/`（提交 `380d42b`），不修改其代码。
完整套件 54k 文件、全量需数十分钟，不进入 CI；日常回归仍以 Vitest 差分测试为主。
需要额外信号时运行 `tests/test262/runner.mjs`，范围仅限 `test/language/**`，
**不测标准库对象**（不含 `built-ins` / `intl402` / `staging` / `annexB`）。
测试范围的唯一指导是 `tests/test262/features.yml`：轻量语法分组（目录前缀 + frontmatter 标签），
不维护用例清单，也不复制 Test262 以 built-ins 为主的 `WEB_FEATURES.yml`。

### 2.1 口径

- 默认运行 `features.yml` 中所有分组，`--feature` 只跑某一分组；未定义的名字按 frontmatter 标签匹配。
- 只做诊断、不作为门禁：已知语义缺口会产生大量 mismatch，退出码始终为 0。
- 不设通过率指标、不维护 ignore 清单；明确不支持的语法记录在 `docs/guide/supported-syntax.md`。
- 运行器为每个用例创建独立 realm，harness 先于测试执行，测试主体被包装为 `__bv_main` 真正虚拟化，
  避免「harness 被虚拟化、测试逻辑仍跑原生」的虚高。

### 2.2 运行与扩充

```bash
git submodule update --init test262
pnpm run build
node tests/test262/runner.mjs
node tests/test262/runner.mjs --feature control-flow
node tests/test262/runner.mjs --filter statements/try
node tests/test262/runner.mjs --report test262-report.json
```

运行器按特性分组 / 目录 / 归一化错误类型汇总失败，`--report` 导出逐例 JSON，便于按类修复。

分组与排除规则见 `tests/test262/README.md`。要覆盖新的语法区域时只需在 `features.yml`
中增加分组（目录前缀 / 标签），无需维护具体用例路径。

## 3. 后续里程碑

已完成的核心能力不再按里程碑展开；当前支持范围见
[docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)。

### M7：ES5 收口到 90%+

按「一处修复覆盖多例」的原则排序：

1. **内置对象语义**（Array / String / Object.defineProperty / Date / Function.prototype 等）
   —— 可复用现有的独立 realm 测试能力。
2. **求值顺序细节**：MemberExpression 的 `base` 检查与 `ToPropertyKey` 顺序（compound assignment 系列）。
3. **getter / setter**：VM 函数已可被宿主调用，可重新实现访问器（此前因句柄不可调用而放弃）。
4. **`super` 与完整类继承**：`extends` 原型链、home object、父构造调用。
5. **mapped arguments**：形参与 `arguments` 的双向映射。
6. **annexB / global-code / function-code**：块级函数声明、全局代码语义。
7. **`eval`**：仅在能保证作用域注入正确时才做；否则永久忽略（见 §6）。

### M8：ES2015 达标

- `class` 完整语义（继承、super、静态块外的静态成员）
- 生成器 / 迭代器协议（`yield*`、`Symbol.iterator`）
- 解构、默认参数、rest/spread 的剩余边界
- 模块（ESM）边界与 TDZ
- `Proxy` / `Reflect` 常用路径

### M9：ES2016–ES2020

`async` 迭代、`Object` 新方法、可选链、空值合并、`BigInt`、`Promise` 组合子、
动态 `import()`、`import.meta`。

### M10：ES2021–ES2025

逻辑赋值、类字段与私有成员、`Array.prototype.at`/`findLast`、`Object.hasOwn`、
`Set` 方法、`Temporal`（如纳入范围）、装饰器（如纳入范围）。

### M11：工程化与生态

- **按需核验**：Test262 语法层子集由 `tests/test262/runner.mjs` 手动运行，不进入 CI；CI 依赖 Vitest 差分测试。运行器仍需覆盖 `module` / `async` 用例，`--shared-realm` 仅作快速冒烟。
- 报告可视化：每版本 summary + 趋势
- 性能：VM 执行开销基准与优化（解释器热路径、常量池布局）
- 生态：Vite/Rollup/Webpack 插件完善、sourcemap 支持、CLI 增量构建

## 4. 每个特性的闭环流程

```bash
# 1) 在 packages/core/test/*.test.ts 中补该特性的差分测试（原生 vs VM）
# 2) 运行 Vitest 回归
pnpm run test

# 3) 按需用 Test262 语法层子集补充外部信号
node tests/test262/runner.mjs --filter <相关目录>

# 4) 提交
```

约定：

- 新增语法前先更新 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md) 的支持矩阵。
- 每个修复都要有**差分测试**（原生 vs VM 比对返回值、异常与副作用）。
- 大范围改动后 `pnpm run test` 必须通过，不允许以跳过用例代替修复；
  Test262 子集按需运行，不进入 CI。

## 5. 度量与报告

| 文件                         | 内容                                          |
| ---------------------------- | --------------------------------------------- |
| `test262/`                   | 只读 Test262 submodule（固定 commit）         |
| `tests/test262/features.yml` | 唯一测试范围指导：语法分组（目录前缀 + 标签） |
| `tests/test262/runner.mjs`   | 按需差分运行器（独立 realm + 主体虚拟化）     |
| `tests/test262/README.md`    | 准备、运行与排除规则                          |

运行器只报告 pass / mismatch / unsupported / native-fail，不统计覆盖率、不作为门禁；
不支持语法由支持矩阵单独维护。

## 6. 不支持语法治理

完整套件的 `ignore.txt` 已随套件移除；不再维护忽略清单，也不设通过率分母。
边界统一记录在 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)：明确不支持的语法
（`with`、直接 `eval`、顶层 `await`、非标准提案等）在支持矩阵中标为 ❌/🟡 并说明限制。

规则：

- 新语法实现前先更新支持矩阵，再补差分测试；未列出的语法默认视为不支持。
- 无法证明语义正确的语法拒绝虚拟化或回退原生，绝不用近似实现换取「通过」。
- 每次能力扩展复审一次边界；能撤销的限制必须撤销。

## 7. 风险

| 风险                   | 影响                     | 应对                                        |
| ---------------------- | ------------------------ | ------------------------------------------- |
| `eval` 需运行时编译    | 与「Runtime 最小化」冲突 | 明确边界，优先保证间接 eval/`Function` 可用 |
| 混淆强度与语义正确冲突 | 产出错误结果             | 拒绝而非近似；失败回退原生                  |
| 语法分组过时           | 新语法缺少外部诊断样本   | 每次能力扩展复审 features.yml 的目录与标签  |
