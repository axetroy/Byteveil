# Test262 差分 / VM 运行（复用官方套件）

本目录复用 [Test262](https://github.com/tc39/test262) 做回归，官方套件以 **git submodule** 固定在 `test262/`（锁定 commit，可复现）。

## 组成

- `runner.mjs`：运行器，支持两种模式（见下）。
- `ignore.txt`：忽略列表（vm 模式下跳过已知未支持用例）。
- `baseline/`：一次全量 vm 模式的结果基线（summary / unsupported / mismatch / 报告）。
- 官方用例来自 `test262/` 子模块（需先 `git submodule update --init --depth 1 test262`）。

## 两种模式

### 1. 差分模式（默认）
虚拟化用 `fallback: "native"`，比较“原生执行”与“虚拟化执行”是否一致。
适合回归：不支持的语法会回退原生，多数用例 pass，`mismatch` 才是语义差异。

```bash
node tests/test262/runner.mjs --root test262 --filter test/language/expressions/
```

### 2. VM 模式（逐个修复未支持项）
真正把用例虚拟化后跑在 VM 上，**编译失败记为 `unsupported`（不回退原生）**，
运行期抛错/结果与原生不一致记为 `mismatch`。配合忽略列表逐个消化：

```bash
# 跑一个子集，导出未支持清单
node tests/test262/runner.mjs --root test262 --mode vm \
  --filter test/language/expressions/ \
  --unsupported-out unsupported.txt

# 把确认暂不处理的条目加入 ignore.txt（每行一个 glob），修复后删除对应行
```

> **口径说明**：vm 模式默认 `--wrap-main`，把顶层脚本包进一个函数并虚拟化它，
> 使测试主体真正在 VM 执行（否则 `obfuscate` 会优先虚拟化 harness 的 `assert`，
> 测试逻辑仍跑原生，覆盖率会虚高）。因此这里的 `coverage` 才是“VM 实际能跑通”的比例。
> 用 `--no-wrap-main` 可关闭包装（回到只虚拟化单个函数）。

## 用法

```bash
# 1) 初始化官方 Test262 子模块（浅初始化）
git submodule update --init --depth 1 test262

# 2) 构建（runner 依赖 dist）
pnpm run build

# 3) 运行（差分 / VM）
node tests/test262/runner.mjs --root test262 --filter test/language/expressions/
node tests/test262/runner.mjs --root test262 --mode vm --filter test/language/expressions/
```

首次克隆仓库时也可直接 `git clone --recursive` 一并拉取子模块。

## 快速迭代（不必每次全量）

默认 `--exec inprocess`（`node:vm` 同进程执行，约 6ms/文件，全量约 5–6 分钟；
`--exec process` 为独立进程池，崩溃隔离、吞吐略优，适合长跑全量）。配合过滤把内层循环降到秒级：

```bash
# 只跑某个特性（按 frontmatter 的 features 标签）
node tests/test262/runner.mjs --root test262 --mode vm --features class-fields

# 按 ES 版本分组测试（其余版本记为 out，不计入 total）
node tests/test262/version-groups.mjs                 # 先看各组数量
node tests/test262/runner.mjs --root test262 --mode vm --version 2015

# 只跑某个子树
node tests/test262/runner.mjs --root test262 --mode vm --filter test/language/expressions/delete/

# 快速冒烟（前 N 个）
node tests/test262/runner.mjs --root test262 --mode vm --limit 200

# 断点续跑（跳过已完成）
node tests/test262/runner.mjs --root test262 --mode vm --resume test262-results.jsonl \
  --per-file test262-results.jsonl
```

建议：**日常用 `--features`/`--filter` 跑相关子集**，修完一个特性再跑一次全量确认；
全量只在 CI/定时任务里跑。

## 状态与忽略列表

- 状态：`pass` / `mismatch` / `unsupported` / `native-fail` / `skip` / `ignored` / `out`。
- `out`：因 `--version` / `--es5` / `--features` 过滤而**不在本次范围**，不计入 `total`。
- `skip`：`module` / `async` 用例（runner 暂无法承载），**计入** `total`。
- `ignore.txt`：每行一个 glob（`*` 通配），`/` 开头按正则；匹配到的用例记为 `ignored`，**计入** `total`。
- 覆盖率口径：`coverage = pass / total`，其中 `total = 收集数 - out`。
  忽略用例会拉低覆盖率，因此不能用忽略刷分。
- 常用参数：`--report <file>` 输出完整 JSON 报告；`--per-file <file>` 逐文件流式写 JSONL；`--summary-out <file>` 只写汇总；`--unsupported-out <file>` 导出未支持清单；`--concurrency N` 并发运行（默认 worker 数）；`--exec inprocess|process` 选择执行单元；`--chunk N` 调整动态派发的块粒度（默认 16，越小削尾越好、IPC 占比越高）；`--resume <jsonl>` 跳过已完成文件并追加续跑。

## 并发架构（预取 + 工作窃取）

`--concurrency > 1` 时由主线程统一调度（`runPool`），两种 `--exec` 模式共用：

- **I/O 预取**：主线程按块并行 `readFile` 并随 chunk 下发，与执行单元的计算重叠，把读盘延迟藏到计算背后（不再由每个 worker 各自串行读盘）。
- **工作窃取**：以 chunk 为粒度动态派发，执行单元空闲即领新活，超大用例不再让静态切片尾部空转。
- **崩溃隔离**：执行单元 OOM/崩溃只重建自己，未完成文件按尝试次数重入队；连续失败才退回主线程串行，任何单元崩溃都不会把用例错记为 `error`，也不连坐其他单元。
- 每个执行单元的堆上限按可用内存/并发数自适应（512–2048MB），避免多单元叠加 OOM。

## realm 隔离

Test262 的 `propertyHelper.verifyProperty` 会**删除属性**来验证 `configurable`（只有传
`{ restore: true }` 才恢复），因此同一 realm 内先跑 native 再跑 VM 会互相污染——
典型症状是 `String.prototype.big.name` 被删后，VM 侧报 "name should be an own property"。

因此 vm 模式默认**每个用例独立 realm**（`--fresh-realm`，默认开启）：

- native 与 VM 各在一个新建的 `vm.Context` 中执行，互不影响；
- harness 在每个 realm 的**全局作用域**先执行一次，测试通过全局名访问
  `assert` / `verifyProperty`（与官方 runner 一致）；
- 需要回到共享 realm（更快、但会被污染）时用 `--shared-realm`。

> 注意：共享 realm 下的覆盖率会虚高或虚低，仅用于快速冒烟，不应作为基线。

## 门禁（手动运行，不在 CI 中）

Test262 套件过重（全量 54k 文件、单线程需数十分钟），**不纳入常规 CI**（AGENTS.md 约定：
未明确要求不运行）。需要门禁校验时手动执行：

1. 初始化 Test262 submodule（浅克隆）；
2. 构建并跑 `--mode vm --es5` 全量（或按需加 `--limit` 切片）；
3. 用 `tests/test262/gate.mjs` 对比 `tests/test262/baseline/summary-es5.json`：
   `pass` 下降、`mismatch`/`unsupported` 上升、`coverage` 下降或 `total` 变化都会失败。

基线更新流程：确认本地全量结果后，把 `test262-summary-es5.json` 复制到
`tests/test262/baseline/summary-es5.json`，并在 PR 中说明原因（新增特性 / 调整忽略清单）。

子模块固定 commit，升级只需 `git submodule update --remote test262` 并提交指针变更。