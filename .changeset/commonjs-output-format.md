---
"byteveil": minor
"@byteveil/core": minor
---

新增 `commonjs` 输出格式

- `obfuscate()` 与 CLI 的 `format` / `--format` 新增 `"commonjs"`：运行时通过 `require` 引入，源码中的 `import` / `export` 会转成 CommonJS。
- Playground 的输出格式选项新增 `commonjs`。
