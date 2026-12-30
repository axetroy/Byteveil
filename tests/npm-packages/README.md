# 真实 npm 包回归测试

用真实社区包做“真实场景差分测试”：从固定快照中的 npm 包下载 tarball，在包内 JS 文件中筛选
自包含函数，分别执行原生 JS 与 Byteveil VM 编译后的函数，比较返回值、异常与实参副作用。

## 运行

```bash
# 需先构建核心包（生成 packages/core/dist）
pnpm run build
pnpm run test:npm-packages

# 快速验证部分包
node tests/npm-packages/runner.mjs --limit 50

# 只跑指定包
node tests/npm-packages/runner.mjs --package lodash

# 写 JSON 报告
node tests/npm-packages/runner.mjs --report npm-report.json
```

默认读取 `packages.json` 中约 1800 个固定版本的社区包，要求至少 1000 个包有可测函数且
差分失败用例为 0；`--limit` 用于调试时默认不检查最低包数门槛，可用 `--min-packages` 指定。

## 测试口径与忽略数

- 每个包下载 registry 上的 tarball，解析 JS/CJS/MJS 文件，跳过类型声明文件。
- 只测试**自包含函数**：编译器无法解析、包含外部引用、异步 / 生成器、宿主上下文（`this`、
  `super`、`arguments`）或动态代码的函数会按原因计入忽略数，不混入通过率。
- 每个函数使用 1~3 组固定实参调用，分别比较原生与 VM 的返回值、异常类型与实参副作用。
- 执行放在 worker 中，单个包超时会终止 worker，并按 `timeout` 记录，不会拖死其余包。
- 报告同时输出下载解析包、有可测函数的包、差分函数 / 用例、失败与各原因忽略数。

## 刷新包快照

```bash
node tests/npm-packages/refresh-list.mjs --count 1800
```

脚本从 npm registry 搜索接口抓取常用关键词的社区包，按月下载量排序并去重，写入
`packages.json`。测试运行时不访问搜索接口，只按快照下载对应版本的 tarball。
