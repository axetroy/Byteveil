---
"@byteveil/plugin": minor
---

新增 Rolldown、Rspack 与 esbuild 构建工具适配：

- `byteveilPlugin()` 现支持 Rolldown（与 Vite / Rollup 共用）。
- 新增 `ByteveilRspackPlugin`，复用 Webpack 插件与 loader 实现。
- 新增 `byteveilEsbuildPlugin()`，在 `onLoad` 阶段虚拟化模块，必要时按需先转译 TypeScript / JSX；esbuild 为可选 peer dependency。
