# Byteveil 测试目录

本目录存放跨包的集成测试、差分测试与 fixtures，不属于任何单个 npm 包的单元测试（单元测试放在 `packages/<pkg>/test/`）。

## 组成

| 目录 / 文件      | 说明                                                          |
| ---------------- | ------------------------------------------------------------- |
| `differential/`  | 差分测试：对比“原生 JS 执行”与“VM 执行”的返回值、异常与副作用 |
| `fuzz/`          | 差分模糊测试：随机生成程序并对比原生与 VM 的执行结果          |
| `integration/`   | 跨包集成测试：构建产物在 Node 中的运行与打包器集成            |
| `fixtures/`      | 测试用的源码片段与 fixture 文件                               |
| `npm-packages/`  | 真实 npm 包回归测试：固定版本社区包的自包含函数差分执行       |
| `test262/`       | Test262 只读 git submodule，用于 CI 语法层差分与无回退门禁    |
| `setup-build.ts` | Vitest 构建前置脚本                                           |
| `tmp-*.json`     | 运行器临时报告（开发诊断用，提交前清理）                      |

## 运行测试

```bash
# 全量（单元 + 集成 + 差分）
pnpm run test

# 带覆盖率
pnpm run test:coverage

# 差分模糊测试（需先 pnpm run build；固定 seed 可复现，默认 200 次迭代）
pnpm run test:fuzz --seed 1 --iterations 1000

# 真实 npm 包回归测试（需先 pnpm run build；默认要求 1000+ 个包有可测函数）
pnpm run test:npm-packages

# 仅跑 Test262 诊断（需要先 --init 子模块；加 --baseline 即为门禁）
node tests/test262/runner.mjs --baseline tests/test262/baseline.json --report test262-report.json
```

## 卸载 test262 子模块

Test262 是**只读 git submodule**，仅用于 CI 的语法层差分诊断，不是日常开发必需。若你不需要跑 Test262，可以不拉子模块：

```bash
git clone https://github.com/axetroy/Byteveil.git   # 不加 --recurse-submodules
cd Byteveel
mkdir -p test262            # 空目录占位，避免 runner 报错
echo "*" > test262/.gitignore
```

此时 Vitest 差分测试正常运行，只跳过 `tests/test262/runner.mjs`（CI 的 `test262` job 会按需 `--init` 子模块，不影响主流水线）。

## 贡献

- 新增语法或 VM 能力前，先更新 [语法支持矩阵](../../docs/guide/supported-syntax.md)，再实现并补差分测试。
- 差分测试需对比“原生 JS 执行”与“VM 执行”的返回值、异常与副作用，不能只比较 JSON。
- 提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/)（`feat:` / `fix:` / `chore:` / `docs:` / `test:` 等）。
