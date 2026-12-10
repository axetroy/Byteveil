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

CI 中可使用 `--check-baseline` 模式，若任意场景的 `vmMs`（运行时性能）相对于基线增长超过 10%，则判定为性能回退并退出码为 1。`compileMs` 为微秒级测量、噪声较大，仅作参考不参与门禁；`outputBytes` 变化需人工评估（可能是功能增加）。

基线文件 `benchmarks/baseline.json` 应在每次性能相关变更后由维护者手动更新并通过 PR 提交。
