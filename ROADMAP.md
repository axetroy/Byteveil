# Byteveil 路线图（ROADMAP）

本文件记录项目的长期方向、质量目标与执行方法。架构细节见 [DESIGN.md](./DESIGN.md)，
当前能力边界见 [docs/supported-syntax.md](./docs/supported-syntax.md)。

## 1. 愿景与定位

Byteveil 把受限的 JavaScript 函数子集编译成自定义字节码，并嵌入自包含的栈式 VM Runtime，
用**提高静态分析成本**的方式保护逻辑。它不提供密码学意义上的机密性，也不追求
「任何 JS 都能跑」——而是在**语义正确**的前提下选择性虚拟化。

由此得出两条不可让步的原则：

1. **语义正确优先于混淆强度**：跑不通的语法就拒绝或回退，不能产出错误结果。
2. **度量要诚实**：通过率必须可复现、口径一致，且必须同时报告忽略数。

## 2. 质量目标：Test262 通过率

### 2.1 口径

统一使用 `tests/test262/runner.mjs --mode vm`：

```
coverage = pass / total
total    = collected - out
```

- `pass`：用例在 VM 化执行下与原生语义一致（含约定为「原生也失败」的 negative 用例）。
- `mismatch`：能编译但运行结果/异常与原生不一致 —— **语义缺陷，必须修**。
- `unsupported`：编译期即不支持 —— **语法缺口，按优先级补**。
- `skip`：`module` / `async` 等 runner 暂无法承载的用例，**计入 total**。
- `ignored`：`ignore.txt` 中明确不做的用例，**计入 total**。
- `out`：因 `--version` / `--es5` / `--features` 过滤而不在本次范围，不计入 total。

> 关键性质：**忽略用例会拉低覆盖率**，因此不能靠扩大忽略来凑指标。
> 覆盖率是进度指标，不能替代「mismatch 逐类清零」这一工程质量目标。

### 2.2 阶段目标

| 阶段 | 范围          | 目标             | 判定方式                                 |
| ---- | ------------- | ---------------- | ---------------------------------------- |
| P1   | ES5           | ≥ 90%            | `--es5` 全量 ≥ 90%，且 mismatch 逐类清零 |
| P2   | ES2015        | ≥ 90%            | `--version 2015`                         |
| P3   | ES2016–ES2020 | 每版 ≥ 90%       | `--version <year>`                       |
| P4   | ES2021+       | 每版 ≥ 80% → 90% | `--version <year>`                       |
| P5   | 全量          | ≥ 90%            | 无 `--version`/`--es5` 限制              |

> 因为 `ignored` 计入分母，P1 的 90% 实际要求**收回大部分忽略用例**（见 §6），
> 而不是只修当前 mismatch。

### 2.3 当前状态（2026-12-03，ES5）

```
collected 54100   out 34802   total 19298
pass 15633   mismatch 1666   unsupported 127   skip 457   ignored 1415
coverage 81.01%
```

按 `pass / total` 口径，P1 的 90% 需要 **pass ≥ 17369**，当前还差 **1736**。

> 2026-12-03 的两处重要修正：
>
> 1. vm 模式改为**每个用例独立 realm**，撤销了此前因「污染内置原型」而忽略的
>    built-ins 目录（M6 主体完成），`test/annexB/built-ins` 从 97/156 提升到 156/156。
> 2. 覆盖率口径改为 `pass / total`，且 `ignored` 计入分母——忽略 `eval` 等
>    用例会如实拉低数字，不再有「排除分母」的虚高。

分版本用例规模（`node tests/test262/version-groups.mjs`）：

| ES 版本 | 用例数 | 其中 module | 其中 async |
| ------- | -----: | ----------: | ---------: |
| ES5     |  19066 |         256 |        199 |
| ES2015  |   7946 |          35 |         69 |
| ES2016  |    113 |           0 |          0 |
| ES2017  |    558 |           0 |        184 |
| ES2018  |   4798 |           0 |       2892 |
| ES2019  |     68 |           0 |          0 |
| ES2020  |   1743 |          75 |        433 |
| ES2021  |    285 |           0 |         65 |
| ES2022  |   5421 |         271 |       1262 |
| ES2023  |    262 |           1 |          0 |
| ES2024  |   5903 |           0 |          0 |
| ES2025  |   7837 |         194 |        503 |

> 版本归属由 frontmatter 的 `features` 推断（`tests/test262/versions.mjs`），是近似值。

## 3. 里程碑

### 已完成（M0–M5）

M0 骨架与函数发现 → M1 字节码 + 栈式 VM → M2 受限 JS 编译 → M3 源码替换与自包含输出
→ M4 语言语义扩展 → M5 混淆与工程化（opcode 随机化、可复现构建、常量池扰动、
Runtime 裁剪、指令融合、构建插件、基准）。

### M6：realm 隔离与宿主互操作（✅ 主体已完成）

**问题**：VM 与测试共享同一 realm 时，测试对内置原型的改写/删除会污染后续用例。
典型例子：`propertyHelper.verifyProperty` 会**删除属性**来验证 `configurable`，
于是「先跑 native 再跑 VM」会让 `String.prototype.big.name` 消失，出现大量
"name should be an own property" 假失败。

**已落地**

- vm 模式**每个用例独立 realm**（`--fresh-realm`，默认开启）：native 与 VM 各自新建
  `vm.Context`，互不污染。
- harness 在每个 realm 的**全局作用域**先执行一次，测试通过全局名访问
  `assert` / `verifyProperty`（与官方 runner 一致）。
- 撤销了此前因「污染内置原型」而忽略的 built-ins 目录（Array / String / Object /
  Date / Function / Set / Map / RegExp / DataView 等）。

**效果**：`test/annexB/built-ins` 从 97 pass / 59 mismatch → **156/156 全通过**；
ES5 整体 pass 8006 → **16011**。

**遗留**：`--shared-realm` 仅保留作快速冒烟；仍需支持 `module` / `async` 用例的执行环境。

### M7：ES5 收口到 90%+

按「一处修复覆盖多例」的原则排序：

1. **内置对象语义**（Array / String / Object.defineProperty / Date / Function.prototype 等）
   —— 依赖 M6 的隔离能力。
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

- **CI 门禁**：Test262 因套件过重已移出常规 CI，改为手动 / 按需运行的基线对比（`gate.mjs`），覆盖率下降即失败。
- 报告可视化：每版本 summary + 趋势
- 性能：VM 执行开销基准与优化（解释器热路径、常量池布局）
- 生态：Vite/Rollup/Webpack 插件完善、sourcemap 支持、CLI 增量构建

## 4. 每个特性的闭环流程

```bash
# 1) 圈定范围（秒级反馈）
node tests/test262/runner.mjs --root test262 --mode vm --version 2015
node tests/test262/runner.mjs --root test262 --mode vm --filter test/language/expressions/delete/
node tests/test262/runner.mjs --root test262 --mode vm --features class-fields

# 2) 导出缺口
node tests/test262/runner.mjs --root test262 --mode vm --version 2015 \
  --unsupported-out gap.txt --per-file results.jsonl

# 3) 修语法/语义 + 补差分测试（packages/core/test/*.test.ts）

# 4) 复跑该分组，确认 mismatch 减少且无回归

# 5) 更新基线（tests/test262/baseline/）+ 提交
```

约定：

- 新增语法前先更新 [docs/supported-syntax.md](./docs/supported-syntax.md) 的支持矩阵。
- 每个修复都要有**差分测试**（原生 vs VM 比对返回值、异常与副作用）。
- 大范围改动后跑一次 `--es5` 全量（约 6 分钟，16 并发）。

## 5. 度量与报告

| 文件                                         | 内容                      |
| -------------------------------------------- | ------------------------- |
| `tests/test262/baseline/summary-es5.json`    | ES5 汇总（含 coverage）   |
| `tests/test262/baseline/unsupported-es5.txt` | 编译期缺口清单            |
| `tests/test262/baseline/feature-backlog.md`  | 按错误/目录分组的待办     |
| `tests/test262/baseline/version-groups.json` | 按 ES 版本分组的用例规模  |
| `tests/test262/ignore.txt`                   | 忽略清单（必须带注释）    |
| `tests/test262/gate.mjs`                     | 覆盖率门禁（手动 / 按需） |

报告时必须同时给出 `pass / mismatch / unsupported / ignored / out`，单看百分比不算数。

## 6. 忽略列表治理

只允许三类原因：

1. **明确不实现的语法**：`with`、直接 `eval`（若最终判定不做）。
2. **非目标版本**：由 `--es5` / `--version` 自动归入 `out`，不需要手工条目。
3. **环境限制**：需要真实 realm 隔离、宿主特有能力等（应为临时项，M6 后清除）。

规则：

- 每条忽略必须有注释说明原因与复审条件。
- 每个里程碑结束复审一次；能撤销的必须撤销。
- **忽略项计入 `total`**：新增忽略会直接降低覆盖率，因此无法用忽略提升指标；
  评审时对比 `ignored` 数量与 `total` 变化。

当前忽略项（573 个，计入分母）：`with`、getter/setter（待 M7 撤销）、`super`（待 M7 撤销）、
类字段（待 M10）、`YieldExpression`（待 M8）、`eval`。污染内置原型类忽略已在 M6 撤销。

忽略机制支持两类条目：路径 glob，以及 `@reason <编译错误子串>`（按整类语法忽略，
新增文件会自动纳入，避免遗漏）。

## 7. 风险

| 风险                   | 影响                     | 应对                                           |
| ---------------------- | ------------------------ | ---------------------------------------------- |
| realm 隔离成本高（M6） | 阻塞大量内置对象用例     | 先做 worker 级隔离验证，再决定是否下沉到用例级 |
| `eval` 需运行时编译    | 与「Runtime 最小化」冲突 | 明确边界，优先保证间接 eval/`Function` 可用    |
| 混淆强度与语义正确冲突 | 产出错误结果             | 拒绝而非近似；失败回退原生                     |
| 忽略项拖低覆盖率       | 90% 目标难以达成         | 把「收回忽略」列入 M6/M7 的明确交付物          |

## 8. 近期计划（未来 3 个迭代）

1. **迭代 1**：M6 隔离方案验证（worker 内独立 realm + 同 realm 自洽），撤销污染类忽略。
2. **迭代 2**：M7 的求值顺序、getter/setter（复用 host-callable 能力）。
3. **迭代 3**：ES2015 首次全量测量，产出 P2 缺口清单；补齐 CI 矩阵与报告可视化。

> Test262 已移出常规 CI（套件过重）；门禁改为手动 / 按需运行 `gate.mjs`（ES5 基线对比，见 `tests/test262/README.md`）。
