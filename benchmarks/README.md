# Benchmarks

Byteveil 性能基准套件，用于测量编译耗时、输出体积、VM 与原生执行性能，并可作为后续优化的对比基线。

## 文件

| 文件              | 说明                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------- |
| `bench-suite.mjs` | 多场景性能基准测试（算术、对象访问、数组、嵌套循环、字符串、递归、条件分支、逻辑运算） |
| `compare.mjs`     | 基准结果比较工具，检测性能回退                                                         |
| `baseline.json`   | 基准基线结果（由 `bench-suite.mjs --save-baseline` 生成）                              |

## 命令

```bash
# 运行完整基准套件（需先 pnpm run build）
node benchmarks/bench-suite.mjs

# 运行并保存基线
node benchmarks/bench-suite.mjs --save-baseline benchmarks/baseline.json

# 与基线比对，检测性能回退
node benchmarks/bench-suite.mjs --check-baseline benchmarks/baseline.json

# 比较两个基准结果文件
node benchmarks/compare.mjs old.json new.json
```

## 指标说明

- **compileMs**：平均每次编译耗时（ms，多轮取中位数）
- **outputBytes**：混淆输出代码体积（字节）
- **coldUs**：单次冷启动耗时（µs），即 `createExecutor` 里的序列化 + 解码 + Runtime 构造
- **nativeMs**：原生 JS 执行总耗时折算回名义 5000 次调用的最小值（ms，预热 + 自适应采样）
- **vmMs**：VM **热执行**耗时折算回名义 5000 次调用的结果（ms）
- **slowdown**：VM 减速倍数（VM / Native）
- **vmIters / nativeIters**：该场景实际执行的迭代次数（自适应采样）
- **vmSamples / nativeSamples**：3 轮采样各自折算回 5000 次调用的结果

VM 计时**复用同一个执行器**（`createExecutor`）。此前用 `executeFunction` 计时，每次
调用都重新序列化、解码并新建 Runtime；短场景里这部分占 70% 以上，使热路径优化
的效果完全失真。冷启动现在单列为 `coldUs`，只作观察，不参与回退门禁。

### 自适应采样

固定 5000 次迭代时，`conditional-branch` 每轮只有一两毫秒，采样噪声很大；
`exception-throw`、`class-inherit` 等却要几百毫秒，拖慢整套基准。现在每个场景按
时间预算预热（VM 80ms / Native 40ms），若相邻批次速度仍提升超过 5%，会继续
预热到 3 倍上限；再做一轮校准，然后让每轮采样目标时长一致（VM 50ms / Native
30ms）：快场景自动增加迭代数，慢场景自动减少迭代数。
最终耗时统一折算回名义 5000 次调用，因此仍可与旧基线按同口径比较量级。

每个场景在独立 Node 子进程中运行，隔离 V8 JIT / IC 状态，避免连续跑大套件时
多态调用点污染导致快场景成倍波动。

每个场景采样 3 轮取最小值（外部调度 / GC 只会让样本变慢）；每轮至少 1200 次
调用以分摊 GC。若窗口不足目标时长一半（JIT 升档）会重算迭代数、清空旧样本并
重采；超过目标两倍（尚未升档或外部抢占）则丢弃该轮，不缩小迭代数。
`vmSamples`、`nativeSamples` 保存折算后的全部样本，`vmMad` 用于噪声带判定。
`compileMs` 每轮编译 50 次、`coldUs` 每轮 300 次，均取 3 轮中位数，仅作观察。

## 性能回退检测

`--check-baseline` 只对 VM 执行时间（`vmMs`）判定回退。为避免短场景的采样噪声误报，
容差取以下三者的最大值：

- **绝对下限 2ms**：吸收极短场景（native 仅 0.09ms 级）的抖动；
- **相对阈值**：基线 < 100ms 的短场景用 40%，更长场景用 30%。门禁只抓「大幅
  回退」：3 轮采样无法可靠区分 15% 的真实退化与跨运行抖动（实测可达 20–30%），
  把阈值放宽到 30%/40% 后仍能稳稳抓住 2× 级别的回退，也不会每次 CI 都误报；
- **MAD × 3**：本轮与基线采样的中位绝对偏差，把采样自身噪声计入容差。

超过容差才标记 `[REGRESSION]` 并以退出码 1 中断；落在 10% 与容差之间的标记
`[suspicious]`，只提示不失败（实测短场景常见 11–18% 抖动，固定 10% 阈值会误报）。
人为把基线减半验证过门禁仍能抓到 2× 的真实回退。

`compileMs` 为微秒级测量、噪声大，仅作参考不参与门禁；`coldUs` 同理（只打印比值）。
`outputBytes` 变化需人工评估（可能是功能增加）。基线文件记录 `vmMad` / `vmSamples`，
旧基线缺少这些字段时退化为「绝对下限 + 相对阈值」判定。

**注意**：旧基线（2026-12-13 12:59 之前）的 `vmMs` 包含每次调用的冷启动成本，
与新口径不可直接比较；升级基准后须用 `--save-baseline` 重新生成基线。
自适应采样 + 子进程隔离（2026-12-27 之后）虽然仍折算回 5000 次调用，但预热
更充分、调用点保持单态，短场景基线值通常会比旧的固定 5000 次口径更低；升级后
同样需要用 `--save-baseline` 重新生成。

基线文件 `benchmarks/baseline.json` 应在每次性能相关变更后由维护者手动更新并通过 PR 提交。

### 历史曲线口径

基线文件带 `protocol` 字段（定义在 `scripts/bench-protocol.mjs`），标识预热、采样、
进程隔离等测量逻辑的版本；改动测量逻辑时须递增该版本。`scripts/bench-history.mjs`
把口径写入 `history.json`，并标记「孤立尖峰」为 `outlier`；文档趋势图默认展示可抵消
runner 波动的 `slowdown`，异常点不连线、口径切换处断线。
