# Test262 基线说明

本目录只保留**权威且可机器校验**的基线文件，说明见 [ROADMAP.md](../../../ROADMAP.md)。
历史汇总数字不再重复记录，避免与实测漂移。

| 文件 | 内容 |
| --- | --- |
| `summary-es5.json` | ES5 运行汇总（CI 门禁比对基准） |
| `unsupported-es5.txt` | 编译期不支持的用例清单 |
| `feature-backlog.md` | 按错误类型 / 目录分组的待办与忽略分布 |
| `version-groups.json` | 按 ECMAScript 版本分组的用例规模 |

## 口径

```
coverage = pass / total
total    = collected - out
```

- `skip`、`ignored` **计入** `total`：忽略用例会拉低覆盖率，不能靠忽略刷分。
- `out` 是版本/特性过滤排除的用例，不计入。

## 生成与校验

```bash
node tests/test262/runner.mjs --root test262 --mode vm --es5 \
  --concurrency 8 --summary-out test262-summary-es5.json \
  --per-file test262-results-es5.jsonl --unsupported-out test262-unsupported-es5.txt

node tests/test262/gate.mjs test262-summary-es5.json   # 与基线比对
```

CI 中由 `.github/workflows/ci.yml` 的 `test262` job 执行，低于基线即失败。
