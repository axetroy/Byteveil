# Test262 VM 模式基线

> 由 `tests/test262/runner.mjs --mode vm`（wrap-main + 正确 frontmatter）全量运行生成。

## 汇总

```json
{
  "total": 54100,
  "pass": 8402,
  "mismatch": 26485,
  "unsupported": 12870,
  "native-fail": 0,
  "skip": 6343,
  "ignored": 0,
  "error": 0,
  "coverage": 0.17593232405720627
}
```

- 覆盖率 = pass / (total - skip - ignored) = **17.59%**
- 说明：vm 模式把顶层脚本包进函数后虚拟化，测试主体真正在 VM 执行；
  因此这是“VM 实际能跑通”的比例，而非“产物未崩溃”的差分通过率。
- `unsupported` 清单见 `unsupported.txt`（编译阶段即不支持）。
- `mismatch` 为编译通过但运行结果/异常与原生不一致（语义差异），需逐个修。

## ES5 分组（`--es5`，非 ES5 记为 ignored、不计入覆盖率）

```json
{
  "total": 54100,
  "pass": 11073,
  "mismatch": 6469,
  "unsupported": 1152,
  "skip": 461,
  "ignored": 34945,
  "coverage": 0.25890660104846475
}
```

> 注：此前 ES5 数字（25.89%）因沙箱缺少 `atob`（生成产物解码 base64 失败）而严重偏低；
> 补齐 `atob`/`btoa` 后的真实结果如下。

明细：`summary-es5.json` / `unsupported-es5.txt` / `feature-backlog.md`。

## ES5 已知未支持大类（示例）

- `eval` 直接/间接求值、`with` 的 unscopables 语义、`delete` 未限定标识符
- `Function` 构造器、`new.target`、全局对象细节
- 类字段 / 私有成员 / 可选链 / 模板字符串等 M4+ 语法
