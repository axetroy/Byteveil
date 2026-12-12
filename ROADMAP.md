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
（`with`、`eval` / `Function` 构造器、顶层 `await`、非标准提案等）在支持矩阵中标为 ❌/🟡 并说明限制。

规则：

- 新语法实现前先更新支持矩阵，再补差分测试；未列出的语法默认视为不支持。
- 无法证明语义正确的语法拒绝虚拟化或回退原生，绝不用近似实现换取「通过」。
- 每次能力扩展复审一次边界；能撤销的限制必须撤销。

## 7. 风险

| 风险                   | 影响                     | 应对                                       |
| ---------------------- | ------------------------ | ------------------------------------------ |
| `eval` 需运行时编译    | 与「Runtime 最小化」冲突 | 已放弃支持：编译期拒绝 + 运行期守卫（§6）  |
| 混淆强度与语义正确冲突 | 产出错误结果             | 拒绝而非近似；失败回退原生                 |
| 语法分组过时           | 新语法缺少外部诊断样本   | 每次能力扩展复审 features.yml 的目录与标签 |

## 8. 体积与执行效率优化（待实施）

本章节记录对字节码产物体积和 VM 执行效率的优化方向，**暂不进入当前里程碑，仅作为后续实施的参考基线**。所有优化必须以语义正确为前提，差分测试通过为底线。

### 8.1 现状与问题

- **体积**：完整运行时约 31.1 KB，仅核心约 27.2 KB。无论函数实际使用多少条 Opcode，产物目前默认引用一份完整运行时，对小函数而言固定开销占主导。
- **效率**：解释器主循环基于 `function*` 生成器 + 超大 `switch` 分发；`pushFrame` 对每个局部槽位使用 `Object.defineProperty` 初始化 Cell；变量读写需 `resolveCell` 遍历环境链；操作数栈为动态 `push/pop` 数组。这些在调用密集型、变量访问密集型的热路径上是主要开销。

### 8.2 核心原则：运行时按模块共享，字节码按函数内联

**不要按“单个函数”定制运行时。** 如果一个文件里有多个虚拟化函数，每个函数各自打包一份定制运行时会导致解释器代码重复，体积反而更大。

正确做法：

1. 构建期扫描该模块中 **所有** 被选中的虚拟化函数，收集它们实际使用到的 Opcode 集合，取**并集**。
2. 根据这个并集生成 **一个** 精简运行时（只保留用到的 `case` 分支，未用到的 Opcode 直接省略，遇到则抛 invalid opcode）。
3. 所有该模块里的虚拟化函数共享这一份运行时实例；每个函数只携带自己的字节码 + 轻量包装器。
4. 进一步可将运行时作为公共 chunk 对外输出，多个输出文件在特性集相同时共享同一运行时，避免跨文件重复。

### 8.3 优化点（按收益排序）

#### A. 按模块粒度定制运行时（体积，架构级）

- 收集模块内所有虚拟化函数的 Opcode 并集，生成专用精简运行时。
- 运行时从核心约 27 KB / 完整约 31 KB 降至 **3–8 KB**（取决于 Opcode 使用广度）。
- 对单文件多函数场景，总体积预期可减 **60–80%**；边际成本仅为每函数自身字节码与包装器。

#### B. 解释器执行模型重构（效率，架构级）

- **同步路径去生成器化**：纯同步函数不再经 `function*` 状态机驱动，改为普通 `while` 循环 + 分发表。
- **局部变量直接寻址**：当前帧 Cell 数组直接作为 `frame.locals`，slot 访问改为数组下标，去掉 `resolveCell` 的环境链遍历（闭包/upvalue 访问保留深度遍历）。
- **固定容量栈 + 栈指针**：预分配固定大小数组，用 `stack[sp++]` / `stack[--sp]` 替代 `push/pop`。
- **分发优化**：按 Opcode 家族拆分超大 `switch`，或采用直接线程化风格对象分发，提升 V8 内联率。
- 预期：同步算术/变量密集型函数执行速度提升 **3–10×**，帧创建开销大幅下降；具体以 `benchmarks/` 基准为准。

#### C. IR 层优化 Pass（体积 + 效率，中等架构改动）

- 在 IR → Bytecode 之间插入轻量优化 Pass：常量折叠、死代码消除、局部值编号（简单 CSE）、常见指令模式融合。
- 保持 IR 验证器在优化前后都运行，保证语义不变。
- 预期：字节码指令数减少约 **15–30%**，体积同幅下降；执行时少解释同等比例的指令，速度提升 **10–30%**。

#### D. 常量池与指令编码微优化（体积，边际收益）

- 构建器默认尝试最紧 `targetWidth=2, operandWidth=1`（已部分实现，可提升为默认）；常见小整数常量（0、1、2、-1 等）在序列化端与池内去重。
- 保留 LZSS 作为可选压缩（已实现），对 gzip 链路保持可关闭。
- 预期：单函数体积再减约 **5–15%**。

### 8.4 综合期望表

| 优化点                              | 维度        | 预期收益                                 | 架构改动幅度                  | 验证方式                        |
| ----------------------------------- | ----------- | ---------------------------------------- | ----------------------------- | ------------------------------- |
| 按模块粒度定制运行时                | 体积        | 运行时 27 KB → 3–8 KB，总体积减 60–80%   | 大（运行时生成模板化）        | 产物体积对比、tree-shaking 检查 |
| 解释器去生成器化 + 局部变量直接寻址 | 效率        | 同步热路径提升 3–10×，帧创建开销大幅下降 | 大（拆分 run、改 frame 布局） | benchmarks/ 差分性能基准        |
| IR 优化 Pass（折叠/DCE/CSE）        | 体积 + 效率 | 指令数减 15–30%，体积同幅下降            | 中（新增 opt Pass）           | 指令数统计、差分执行时间        |
| 常量池/编码微优化                   | 体积        | 再减 5–15%                               | 小                            | 序列化输出大小对比              |

### 8.5 建议实施顺序

1. **先做按模块粒度定制运行时** —— 体积收益最直接，对用户感知最明显，且不改 VM 语义，风险低。
2. **再做解释器同步路径重构** —— 效率收益最大，但改动核心 `runtime.ts`，需配套完善差分/性能基准回归。
3. **最后做 IR 优化 Pass** —— 收益适中，可在上述两项之后累加。
4. 常量池/编码微优化可穿插在任意阶段，作为边际改进。

### 8.6 验收标准

- 所有优化必须保持差分测试（原生 vs VM）通过，返回值、异常与副作用一致。
- 产物体积与基准执行时间须在 `benchmarks/` 中有可复现的 before/after 对比。
- 不得以跳过用例代替修复；大范围改动后 `pnpm run test` 必须通过。
