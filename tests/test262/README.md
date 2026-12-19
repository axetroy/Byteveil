# Test262 语法层核验（CI 诊断步骤，不作为门禁）

Test262 以**只读 git submodule** 固定在仓库根目录 `test262/`（提交 `380d42b73e4b386bdd4364655ca130b03c3ba735`）。
本目录不复制、不修改子模块代码，也**不维护任何用例清单**；测试范围的唯一指导是 `features.yml`。
完整套件有 54k 文件，`features.yml` 覆盖的 `test/language` 分组约 1.7 万用例（含 `async` 用例），
严格 / 非严格双模式单次运行约 10 分钟（异步用例需等待 `$DONE`），已纳入 GitHub Actions 的 `test262` job 作为**诊断步骤（非门禁）**：全量 features.yml 分组，
退出码始终 0，报告作为 `test262-report` artifact 上传。日常回归仍由 Vitest 差分测试承担。

## 组成

| 文件 | 说明 |
| --- | --- |
| `features.yml` | 唯一指导：Byteveil 关心的语法分组 → `test/language` 目录前缀 + frontmatter 标签 |
| `runner.mjs` | 按需运行器：从子模块按分组选用例，原生 vs VM 差分，每用例独立 realm |
| `worker.mjs` | 独立 Node 子进程：按批读取用例并执行，批间 GC，超阈值由 runner 回收重启 |
| `main-realm.mjs` | 少数需要主 realm 的 `global-code` 用例子进程入口 |

范围仅限 `test/language/**`，**不测标准库对象**（`built-ins` / `intl402` / `staging` / `annexB` 全部不纳入）。
`features.yml` 只列目录前缀和标签，不列具体测试文件；Test262 升级时基本无需修改。

## 准备

```bash
git submodule update --init test262   # 克隆失败时可设置 HTTP_PROXY / HTTPS_PROXY
pnpm run build                        # 运行器依赖 packages/core/dist
```

## 运行

```bash
node tests/test262/runner.mjs                        # 默认：features.yml 中所有分组
node tests/test262/runner.mjs --feature control-flow # 只跑一个分组
node tests/test262/runner.mjs --feature BigInt       # 未定义的名字按 frontmatter 标签匹配
node tests/test262/runner.mjs --feature classes --limit 20
node tests/test262/runner.mjs --filter statements/try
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

输出按目录/标签跳过的数量、`pass / mismatch / unsupported / native-fail` 计数，
以及三类失败汇总，便于按类修复：

- **失败最多的特性分组**：每个分组的失败数 / 总数及状态分布；
- **失败最多的目录**：定位到 `test/language` 下的具体目录并给出代表用例；
- **最集中的错误类型**：把异常首行归一化后聚合，同类问题通常只需修一处。

`--report <file>` 导出完整 JSON 报告，含每条失败的用例路径、所属分组、
frontmatter features 标签、原始错误与归一化签名，供后续排序和跟踪。

### 无回退门禁（--baseline）

指定 `--baseline <path>` 后，运行器会将当前 `pass` 数与基线中的 `pass` 数比对，
以及按特性分组比对 `failed` 数。若检测到回退（当前 pass 更少，或某分组 failed
更多），打印 `[REGRESSION]` 错误并以退出码 `1` 退出，CI 将判定失败。

- **总体比对**：`counts.pass` 不得小于基线。
- **分组比对**：在同一特性分组的 `total` 未变时，`failed` 不得增加。

基线文件由 `--update-baseline <path>` 生成，格式与 `--report` 兼容。建议将基线文件
提交到仓库（如 `tests/test262/baseline.json`），CI 直接使用仓库中的基线进行门禁检查。

首次运行或基线文件不存在时，退回为纯诊断模式（退出码 0），不会拒绝构建。

更新基线的流程：维护者确认当前失败是预期的（如语义缺口收缩、已修复的已知问题）
后，手动运行 `--update-baseline` 生成新基线，并通过 PR 提交。

基线文件只包含 `counts.pass` 与 per-feature 的 `total/failed`，体积很小（通常几百字节），
直接提交到仓库即可，**不需要每次 CI 都重新生成**。只有当语义支持范围有预期变化时，
才需要维护者手动更新 baseline 并通过 PR 提交。

> **基线绑定 Node 大版本**：仓库中的 `baseline.json` 由 Node 26（CI 使用的版本）生成。
> 宿主 Node 版本不同时，`sloppy` 下对不可解析引用赋值的错误类名等细节会变
> （例如 Node 22 上 `expressions/compound-assignment` 有 11 例得到 TypeError 而非
> ReferenceError），`pass` 数会低于基线并触发假的 `[REGRESSION]`。门禁结论以 CI 为准；
> 本地换版本复跑时不要据此更新基线。

## 排除范围

- 明确不支持 / runner 无法承载：`module` 标志，`negative`、`raw`，
  `eval`、`Function` 构造器、`with`、动态 import、`import-defer`、
  `module-code` / 顶层 await、atomics、temporal，以及超大用例。
- 静态规则判不出来、但会在运行期触发动态代码守卫的用例
  （如 `(function(){}).constructor(...)`），由 `scripts/scan-test262.mjs`
  的 `EXTRA_INVALID` 表逐条登记。
- 原生执行自身失败、无法归因于 VM：装饰器语法、转义关键字字段、`toPropertyKey`
  单次调用的新版语义、旧 S11.13.x 赋值顺序用例、module fixture、`arguments-label`
  类字段早错用例。
- 不匹配任何 `features.yml` 分组的文件记为 `out`，只计数不匹配、不执行。

## 为什么不复用 Test262 的 WEB_FEATURES.yml

后者 124 个特性中只有 38 个含 `test/language` 路径，绝大多数条目是 `built-ins` / `intl402`
的标准库对象，且特性名是 WebDX 概念，与 Byteveil 支持矩阵不对齐。我们只维护自己关心的语法分组。

Test262 的版权与许可见 `test262/LICENSE`（BSD 3-Clause）；分发时请保留其声明。
