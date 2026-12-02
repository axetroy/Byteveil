# Test262 差分（复用官方套件）

本目录用于复用 [Test262](https://github.com/tc39/test262) 做差分回归，而非重复造轮子。
官方套件以 **git submodule** 形式固定在 `test262/`（锁定 commit，可复现）。

## 组成

- `runner.mjs`：差分运行器。读取 frontmatter 与 `harness/assert.js`，原生执行 + 虚拟化执行（`fallback: "native"`），比较结果。
- `fixtures/es5/`：仓库内精选 ES5 用例（无 Test262 检出时用于 CI 冒烟）。
- `differential.test.ts`：对 `fixtures/es5` 的 vitest 差分（随 `pnpm run test` 运行）。

## 用法

```bash
# 1) 初始化官方 Test262 子模块（浅初始化）
git submodule update --init --depth 1 test262

# 2) 构建（runner 依赖 dist）
pnpm run build

# 3) 运行差分（可加 --filter 缩小范围）
node tests/test262/runner.mjs --root test262 --filter test/language/expressions/
```

首次克隆仓库时也可直接 `git clone --recursive` 一并拉取子模块。

输出为 JSON 汇总（total/pass/mismatch/native-fail/skip）与失败清单。CI 中由 `.github/workflows/test262.yml`（手动/每周，非阻塞）执行。

## 说明

- `module` / `async` 用例暂跳过（需要 ESM/异步 harness）。
- 不支持的语法会 `fallback: native`，因此多数用例应与原生一致（pass）；`mismatch` 才是需要关注的语义差异。
- 子模块固定 commit，升级 Test262 只需 `git submodule update --remote test262` 并提交指针变更。
