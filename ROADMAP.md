# Byteveil 路线图（ROADMAP）

本文件记录项目的长期方向、质量目标与执行方法。架构细节见 [DESIGN.md](./DESIGN.md)，
当前能力边界见 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)。

## 1. 愿景与定位

Byteveil 把受限的 JavaScript 函数子集编译成自定义字节码，并嵌入自包含的寄存器式 VM Runtime，
用**提高静态分析成本**的方式保护逻辑。它不提供密码学意义上的机密性，也不追求
「任何 JS 都能跑」——而是在**语义正确**的前提下选择性虚拟化。

由此得出两条不可让步的原则：

1. **语义正确优先于混淆强度**：跑不通的语法就拒绝或回退，不能产出错误结果。
2. **度量要诚实**：回归结论必须可复现、口径一致；任何通过率指标都必须同时报告忽略数。

## 2. 质量基线：Test262 语法层核验（按需诊断 + 门禁）

Test262 以**只读子模块**固定在 `test262/`（提交 `380d42b`），不修改其代码。
完整套件 54k 文件、全量需数十分钟，不进入 CI；日常回归仍以 Vitest 差分测试为主。
需要额外信号时运行 `pnpm run test:262`，范围仅限 `test/language/**`，
**不测标准库对象**（不含 `built-ins` / `intl402` / `staging` / `annexB`）。

测试范围的**唯一来源**是 `tests/test262/valid-list.txt`，由
`scripts/scan-test262.mjs` 用 Acorn AST 扫描生成。不维护 `features.yml` 分组，
也不复制 Test262 以 built-ins 为主的 `WEB_FEATURES.yml`。扫描器把文件分为三类：

| 列表                    | 含义                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `valid-list.txt`        | 可发布测试，唯一进入 runner 的清单                                                                     |
| `invalid-list.txt`      | 明确不支持的语法（`eval` / `with` / `new Function` / 装饰器 / 动态 `import()` / 顶层 `await`），附原因 |
| `syntax-error-list.txt` | 源码本身含语法错误的文件，附错误信息                                                                   |

### 2.1 口径

- runner 只读 `valid-list.txt`，逐例执行，不再遍历目录、不按 frontmatter 过滤。
- `counts` 为 `total / pass / failed`；`failed` 细分为 `mismatch / unsupported / native-fail`。
  基线文件另含 `directories`（每个目录的通过数），便于定位是哪一类语义退化。
- 默认纯诊断（退出码 0）；传 `--baseline tests/test262/baseline.json` 时作为**门禁**：
  当前 `pass` 低于基线即判回退、退出码 1，并列出通过数下降的目录。CI 在 Node 26 上跑这道门禁。
- 明确不支持的语法记录在 `docs/guide/supported-syntax.md`，不维护 ignore 清单、不设通过率指标。
- 运行器为每个用例创建独立 realm，harness 先于测试执行，测试主体被包装为 `__bv_main` 真正虚拟化，
  避免「harness 被虚拟化、测试逻辑仍跑原生」的虚高。
- native 语法错误时 VM 只要没有运行时失败即记为 pass：既允许同样以语法错误拒绝，
  也允许 VM 正确接受宿主尚未实现的规范语法。

### 2.2 运行与扩充

```bash
git submodule update --init test262
pnpm run build
pnpm run test:262                                   # 从 valid-list 全量诊断
node tests/test262/runner.mjs --filter statements/try
node tests/test262/runner.mjs --report test262-report.json
node tests/test262/runner.mjs --baseline tests/test262/baseline.json  # CI 门禁

node scripts/scan-test262.mjs                        # 重新生成三份清单
node tests/test262/runner.mjs --update-baseline tests/test262/baseline.json
```

生成规则与失败分类见 `tests/test262/README.md`。要覆盖新的语法区域时重新运行扫描器，
并检查 `invalid-list.txt` 中是否有应从支持矩阵移入 `valid-list.txt` 的条目。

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
5. **mapped arguments**：✅ 已支持（非严格 + 简单形参列表双向映射；严格或非简单形参列表按规范为 unmapped）。
6. **annexB / global-code / function-code**：块级函数声明、全局代码语义。
7. **`eval` / `Function`**：不再列入目标。完整 eval 需要运行时可变环境记录，与
   「Runtime 最小化」冲突，已改为整体拒绝（编译期拒绝、运行期守卫，见 §6）。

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

- **Test262 门禁**：`pnpm run test:262 -- --baseline tests/test262/baseline.json`（Node 26）进入 CI，
  只有 `pass` 不回退才放行；日常开发仍以 Vitest 差分测试为主。运行器覆盖 `module` / `async` 用例。
- 报告可视化：每版本 summary + 趋势
- 性能：VM 执行开销基准与优化（解释器热路径、常量池布局）
- 生态：Vite/Rollup/Webpack 插件完善、sourcemap 支持、CLI 增量构建

## 4. 每个特性的闭环流程

```bash
# 1) 在 packages/core/test/*.test.ts 中补该特性的差分测试（原生 vs VM）
# 2) 运行 Vitest 回归
pnpm run test

# 3) 按需用 Test262 语法层子集补充外部信号
pnpm run test:262 -- --filter <相关目录>

# 4) 提交
```

约定：

- 新增语法前先更新 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md) 的支持矩阵。
- 每个修复都要有**差分测试**（原生 vs VM 比对返回值、异常与副作用）。
- 大范围改动后 `pnpm run test` 必须通过，不允许以跳过用例代替修复；
  Test262 子集按需诊断，基线门禁进入 CI。

## 5. 度量与报告

| 文件                                  | 内容                                                |
| ------------------------------------- | --------------------------------------------------- |
| `test262/`                            | 只读 Test262 submodule（固定 commit）               |
| `scripts/scan-test262.mjs`            | AST 扫描器，生成三份清单                            |
| `tests/test262/valid-list.txt`        | 唯一测试范围来源                                    |
| `tests/test262/invalid-list.txt`      | 不支持语法（含原因）                                |
| `tests/test262/syntax-error-list.txt` | 语法错误文件（含错误信息）                          |
| `tests/test262/runner.mjs`            | 差分运行器（独立 realm + 主体虚拟化），支持基线门禁 |
| `tests/test262/baseline.json`         | CI 门禁基线（`counts` + 按目录通过数）              |
| `tests/test262/README.md`             | 准备、运行与清单生成规则                            |

运行器报告 `counts.total/pass/failed`（failed 细分为 mismatch / unsupported / native-fail），
不统计覆盖率；`--baseline` 检查 pass 不回退并定位下降的目录。不支持语法由支持矩阵单独维护。

## 6. 不支持语法治理

完整套件的 `ignore.txt` 已随套件移除；不再维护忽略清单，也不设通过率分母。
边界统一记录在 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)：明确不支持的语法
（`with`、`eval` / `Function` 构造器、顶层 `await`、非标准提案等）在支持矩阵中标为 ❌/🟡 并说明限制。

规则：

- 新语法实现前先更新支持矩阵，再补差分测试；未列出的语法默认视为不支持。
- 无法证明语义正确的语法拒绝虚拟化或回退原生，绝不用近似实现换取「通过」。
- 每次能力扩展复审一次边界；能撤销的限制必须撤销。

## 7. 风险

| 风险                   | 影响                     | 应对                                                       |
| ---------------------- | ------------------------ | ---------------------------------------------------------- |
| `eval` 需运行时编译    | 与「Runtime 最小化」冲突 | 已放弃支持：编译期拒绝 + 运行期守卫（§6）                  |
| 混淆强度与语义正确冲突 | 产出错误结果             | 拒绝而非近似；失败回退原生                                 |
| 清单过时               | 新语法缺少外部诊断样本   | 每次能力扩展重跑 `scripts/scan-test262.mjs` 并核对三份清单 |

## 8. 体积与执行效率优化（待实施）

本章节记录寄存器 VM 下的产物体积与执行效率优化方向，所有优化必须以语义正确为前提，差分测试通过为底线。

### 8.1 现状

- **运行时**：单一完整入口，包含寄存器解释器、v18 容器编解码与全部语法特性；内嵌运行时是 min 产物，边界由 `scripts/check-runtime-strings.mjs` 守卫。
- **字节码**：1 字节 `ROP` 指令 + u16 操作数；v18 `BVRG` 容器支持 seed 字符串掩码、可选常量池置换与 LZSS 压缩。
- **执行**：每帧拥有寄存器文件与槽位 Cell 环境，不维护操作数栈；`FeedbackVector` 提供二元运算、调用与属性读写反馈，属性内联缓存命中前校验描述符与原型。
- **中端**：常量折叠、跨块常量传播、死存储删除、常见模式融合与临时槽位复用已经落地。
- **产物**：`obfuscate` 支持函数粒度回退、模块级聚合编译与宿主绑定活桥接；`usedOpcodes` 返回产物实际使用的 Opcode 并集。

### 8.2 核心原则

- 运行时按模块共享，不按单个函数拆分运行时。
- 任何性能改动都用 `benchmarks/` 的独立进程、多轮采样与前后交替对照决定，不以调度器直觉替代数据。
- 先删除不必要的指令与语义检查，再考虑分发器微调。

### 8.3 优化方向

#### A. 运行时按需裁剪（体积）

- `createRuntime(bytes, { supportedOpcodes })` 已支持创建期校验 Opcode 白名单；按模块并集生成精简解释器尚未默认接入产物路径。
- 接入前需要确定跨文件共享运行时 chunk 的策略，避免多函数重复打包运行时。

#### B. 解释器热路径（效率）

- 评估寄存器文件与环境 Cell 的访问布局、帧创建成本、操作数读取边界检查。
- 评估 `FeedbackVector` 缓存命中率，优先优化高频属性 / 调用路径。
- 保持固定宽度 u16 操作数的简单解码规则；需要改变帧表示或调度方式时，必须先有可复现基准。

#### C. IR 与字节码优化（体积 + 效率）

- 常量折叠（`ir/fold.ts`）、跨块常量传播与死存储删除（`ir/constant-prop.ts`）、指令融合（`ir/optimizer.ts`）、不可达函数裁剪（`ir/prune.ts`）和临时槽位复用（`ir/slots.ts`）已落地。
- 继续按实际基准评估新的融合与降级策略；CSE 等优化红利必须在当前寄存器后端重新测量后再采用。

#### D. 容器与编码（体积）

- v18 容器使用小端定长字段与 u16 操作数；LZSS 压缩仅在确实变小时采用。
- 后续可评估常量池去重、字符串编码与压缩收益，但必须保持版本化容器与严格解码校验。

### 8.4 验收标准

- 所有优化必须保持差分测试（原生 vs VM）通过，返回值、异常与副作用一致。
- 产物体积与基准执行时间须在 `benchmarks/` 中有可复现的 before/after 对比。
- 修改容器格式时同步提升 `REG_BINARY_VERSION` 并更新测试与 changeset。
- 不得以跳过用例代替修复；大范围改动后 `pnpm run test` 必须通过。
