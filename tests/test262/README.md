# Test262 语法层核验（无回退门禁）

Test262 以**只读 git submodule** 固定在仓库根目录 `test262/`（提交 `380d42b73e4b386bdd4364655ca130b03c3ba735`）。
本目录不复制、不修改子模块代码；测试范围由 `scripts/scan-test262.mjs` 扫描 `test/language` 生成的三份清单确定，
`runner.mjs` 按 `valid-list.txt` 执行原生 vs VM 差分并对照 `baseline.json` 做无回退门禁。
当前 `valid-list.txt` 共 21220 个用例（含 `async` 与负向解析 / 早期错误用例），
`baseline.json` 为 21220/21220 全过；严格 / 非严格双模式单次运行约 10 分钟（异步用例需等待 `$DONE`）。

## 组成

| 文件 | 说明 |
| --- | --- |
| `valid-list.txt` | `runner.mjs` 的唯一用例清单，21220 个（由 `node scripts/scan-test262.mjs` 生成） |
| `invalid-list.txt` | 因不支持语法被排除的文件及原因，2149 个（同上生成） |
| `syntax-error-list.txt` | 解析失败且非负向解析用例的文件及错误信息，463 个（同上生成） |
| `baseline.json` | 门禁基线：`counts.pass` 与目录级通过数 |
| `runner.mjs` | 按需运行器：读清单、调度 worker、对照基线 |
| `worker.mjs` | 独立 Node 子进程：按批读取用例并执行，批间 GC，超阈值由 runner 回收重启 |
| `main-realm.mjs` | 少数需要主 realm 的 `global-code` 用例子进程入口 |

范围仅限 `test/language/**`，**不测标准库对象**（`built-ins` / `intl402` / `staging` / `annexB` 全部不纳入）。
清单由扫描脚本维护；Test262 升级或前端解析能力变化时重新运行 `node scripts/scan-test262.mjs` 并按需更新基线。

## 准备

```bash
git submodule update --init test262   # 克隆失败时可设置 HTTP_PROXY / HTTPS_PROXY
pnpm run build                        # 运行器依赖 packages/core/dist
```

## 运行

```bash
node scripts/scan-test262.mjs                                   # 重新生成三份清单
node tests/test262/runner.mjs                                   # 默认：valid-list.txt 全量
node tests/test262/runner.mjs --filter statements/try
node tests/test262/runner.mjs --limit 20
node tests/test262/runner.mjs --report test262-report.json
node tests/test262/runner.mjs --baseline tests/test262/baseline.json       # 无回退门禁模式
node tests/test262/runner.mjs --update-baseline tests/test262/baseline.json # 生成/更新基线
```

运行器的 worker 使用独立 Node 子进程（默认与运行 runner 的 Node 相同，即宿主机 Node），
主进程只保存用例路径与结果，frontmatter / 源码由 worker 按需读取，runtime 与 harness
只预编译一次。每个 worker 默认限制 V8 堆 `384MB`，RSS 超过 `512MB` 或累计处理
`1000` 个用例后回收重启，避免 `vm` context 长期堆积导致内存涨到 GB 级。可用参数按需调整：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--workers <n>` | `min(cpu-1, 8)` | 并行 worker 子进程数 |
| `--heap-mb <n>` | `384` | 每个 worker 的 `--max-old-space-size` |
| `--recycle-mb <n>` | `512` | worker RSS 超过该值后回收重启 |
| `--recycle-tests <n>` | `1000` | worker 累计处理用例数上限，`0` 表示不按数量回收 |
| `--batch-size <n>` | `100` | 每次下发给 worker 的用例数 |
| `--node <path>` | 当前 Node | 启动 worker 的 Node 可执行文件，也可用 `BYTEVEIL_NODE` 指定 |
| `--stack-size <kb>` | `4096` | worker 的 V8 栈大小（对齐旧 worker_threads 默认值） |

运行器按 Test262 的严格模式语义执行：`onlyStrict` 只跑严格模式，`noStrict` 只跑
非严格模式，没有这两个 flag 的用例分别跑两种模式，只有两者都通过才记为 `pass`。
失败信息带 `[strict]` / `[sloppy]` 前缀，便于定位模式相关差异。

带 `async` flag 的用例也会执行：运行器向每个 realm 注入 `$DONE`，等待用例在
1 秒内报告完成（超时记为失败）。`asyncTest` / `assert.throwsAsync` 等辅助函数
由用例 frontmatter 的 includes 正常加载。

输出 `pass / mismatch / unsupported / native-fail` 计数，以及两类失败汇总，便于按类修复：

- **失败最多的目录**：定位到 `test/language` 下的具体目录并给出代表用例；
- **最集中的错误类型**：把异常首行归一化后聚合，同类问题通常只需修一处。

`--report <file>` 导出完整 JSON 报告，含每条失败的用例路径、frontmatter features
标签、原始错误与归一化签名，供后续排序和跟踪。

### 无回退门禁（--baseline）

指定 `--baseline <path>` 后，运行器会将当前 `pass` 数与基线比对；若检测到回退
（当前 `pass` 少于基线），打印 `[REGRESSION]` 错误并以退出码 `1` 退出，CI 将判定失败，
同时列出目录级通过数的变化帮助定位。

基线文件由 `--update-baseline <path>` 生成，包含 `counts.total / pass / failed` 与
每个目录的通过数 `directories`。建议将基线文件提交到仓库
（如 `tests/test262/baseline.json`），CI 直接使用仓库中的基线进行门禁检查。

首次运行或基线文件不存在时，退回为纯诊断模式（退出码 0），不会拒绝构建。

更新基线的流程：维护者确认用例清单或语义支持范围变化是预期的（如加入此前排除的
早期错误用例、修复已知问题）后，手动运行 `--update-baseline` 生成新基线，并通过 PR 提交。

> **基线绑定 Node 大版本**：仓库中的 `baseline.json` 由 Node 26（CI 使用的版本）生成。
> 宿主 Node 版本不同时，`sloppy` 下对不可解析引用赋值的错误类名等细节会变
> （例如 Node 22 上 `expressions/compound-assignment` 有 11 例得到 TypeError 而非
> ReferenceError），`pass` 数会低于基线并触发假的 `[REGRESSION]`。门禁结论以 CI 为准；
> 本地换版本复跑时不要据此更新基线。

## 排除范围

`scripts/scan-test262.mjs` 扫描 `test/language/**` 并把文件分为三类：

- `valid-list.txt`：可执行的用例。包含 frontmatter 声明 `negative: phase: parse/early, type: SyntaxError`
  的负向解析 / 早期错误用例——它们本就应当被前端以 `SyntaxError` 拒绝，由 `worker.mjs`
  的 `expectsParseError` 分支校验，即使正文含 `eval` / `with` / 动态 import 也无需排除。
- `invalid-list.txt`：明确不支持或 runner 无法承载：`eval`、`Function` 构造器、`with`、
  动态 import（runner 未注入 `__bv_import_fn`）、装饰器、顶层 await；以及
  `EXTRA_INVALID` 中静态规则判不出来、但会在运行期触发动态代码守卫的用例
  （如 `(function(){}).constructor(...)`）。
- `syntax-error-list.txt`：Acorn 解析失败且非负向解析用例的文件（含真实语法错误用例与
  尚未支持的装饰器 / module 语法）。

Test262 的版权与许可见 `test262/LICENSE`（BSD 3-Clause）；分发时请保留其声明。
