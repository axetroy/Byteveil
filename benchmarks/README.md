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
- **nativeMs**：原生 JS 执行总耗时（ms，预热 + 多轮取中位数）
- **vmMs**：VM 执行总耗时（ms，预热 + 多轮取中位数）
- **slowdown**：VM 减速倍数（VM / Native）

每个场景先预热 200 次让 JIT/GC 进入稳态，再采样 3 轮取中位数，以降低短时长场景的测量噪声。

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

`compileMs` 为微秒级测量、噪声大，仅作参考不参与门禁；`outputBytes` 变化需人工
评估（可能是功能增加）。基线文件记录 `vmMad` / `vmSamples`，旧基线缺少这些字段时
退化为「绝对下限 + 相对阈值」判定。

基线文件 `benchmarks/baseline.json` 应在每次性能相关变更后由维护者手动更新并通过 PR 提交。
