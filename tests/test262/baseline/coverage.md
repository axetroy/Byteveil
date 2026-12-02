# Test262 VM 模式基线

> 由 `tests/test262/runner.mjs --mode vm` 全量运行生成，作为逐个修复的起点。

## 汇总

```json
{
  "total": 54100,
  "pass": 53894,
  "mismatch": 179,
  "unsupported": 27,
  "coverage": 0.9961922365988909
}
```

- 覆盖率 = pass / (total - skip - ignored) = **99.62%**
- 逐文件完整结果：`test262-results.jsonl`（仓库根，已 gitignore，可重跑生成）

## unsupported 分组（共 27）

- 20	The only valid meta property for import is 'import.meta'
- 7	Assigning to rvalue

## mismatch（共 179）

清单见 `mismatch.txt`。主要集中在：

- `eval` 直接/间接求值（annexB eval-code、class elements indirect-eval）
- `with` 的 unscopables 语义
- `delete` 未限定标识符
- `Function` 构造器 / `new.target` / 全局对象细节
