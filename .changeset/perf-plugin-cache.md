---
"@byteveil/plugin": patch
"byteveil": patch
---

优化构建插件 transform 性能，并新增 `runtimeMode` 选项

- `transformSource` 新增按「源码 + 模块路径 + 生效选项」内容哈希的结果缓存，命中时直接复用上次 transform 结果，跳过 acorn 解析与 `obfuscate()` 编译。对 watch / HMR / 重复构建下同一文件的反复 transform 有显著收益；仅由 `id` 决定的硬排除（如 `node_modules`、运行时自身）不进缓存，保持原有行为。
- 新增 `runtimeMode` 选项（`"import"` 默认 / `"inline"`），用于切换运行时输出方式。当前 `"inline"` 尚未内置已 bundle 的运行时源码，选用会抛出引导性错误，建议暂使用默认的 `"import"` 模式，或直接调用 `@byteveil/core` 的 `obfuscate()` 并自行传入运行时源码。
- 修复 `ByteveilPluginOptions` 重复定义与未解决的合并冲突，移除未使用导入，代码可正常类型检查与编译。
- 不改变产物语义与对外行为；缓存仅影响构建速度，不影响虚拟化结果。
