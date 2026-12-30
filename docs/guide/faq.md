# 常见问题（FAQ）

本页面收集使用 Byteveil 时的常见问题与排障建议。术语定义请参阅 [名词解释](./glossary.md)。

### Q：Byteveil 能防止代码被逆向吗？

不能完全防止。Byteveil 提高静态分析成本，但攻击者可以通过动态调试等方式还原逻辑。它适合提高逆向门槛，而不是提供绝对机密性。

### Q：哪些代码不能被虚拟化？

使用 `eval`、`with`、`new Function()`、某些 `try/catch/finally` 边界情况等，可能被拒绝虚拟化或回退到原生执行。详情见 [语法支持](./supported-syntax.md)。

### Q：运行时体积大吗？

默认运行时是完整的单一入口（`byteveil/runtime`），包含核心解释器和全部语法特性处理器，不再按产物拆出精简版本。需要评估精简空间时，可以用 `obfuscate()` 返回的 `usedOpcodes` 配合 `scripts/generate-runtime.mjs` 生成裁剪原型。

### Q：性能会下降吗？

会有一定开销。字节码需要经过虚拟机解释执行，通常比原生 JavaScript 慢几倍到十几倍，具体取决于代码复杂度。建议只对核心逻辑做虚拟化，其余代码保持原生。

### Q：能在严格 CSP 下运行吗？

可以。VM Runtime 与虚拟化产物不依赖 `eval` / `new Function`，在禁止 `unsafe-eval` 的严格 CSP 下也能正常运行。

### Q：和市面上的 JS 混淆器（如 JavaScript Obfuscator）有什么区别？

普通混淆器主要做变量名混淆、字符串加密、控制流扁平化，代码仍然是标准 JavaScript，宿主引擎直接执行。Byteveil 则是把代码编译成字节码，由自带的 VM 运行，代码结构发生了根本变化，静态分析难度更高。

### Q：能和 Vite / Rollup / Webpack 一起用吗？

可以。Byteveil 提供对应的构建插件（`@byteveil/plugin`），在打包阶段自动虚拟化选中函数，并注入 `byteveil/runtime` 的 import。详情见 [构建插件](./plugin.md)。

### Q：虚拟化后代码还能调试吗？

不能直接调试原始源码，因为产物中已经是字节码。如果需要调试，建议保留未虚拟化的源码版本用于本地开发调试，只在构建发布产物时启用虚拟化。

### Q：支持 TypeScript 吗？

Byteveil 处理的是已编译成 JavaScript 的代码。用 CLI / API 时，先用 tsc 或构建工具把 TS 编译成 JS，再对生成的 JS 做虚拟化。使用构建插件时，可以在前置转译完成后通过 include 圈定 `.ts` / `.tsx` 等文件；由于转译器通常会剥离注释，这类文件建议用默认的 `includeMode: "whole-file"`，详见 [构建插件](./plugin.md#框架变体文件typescript--jsx--vue)。

### Q：生成的代码体积会变大吗？

会有所增加。产物包含字节码、运行时代码和源码补丁，体积通常会比原始源码大一些。可以启用字节码压缩（`compression`）控制体积；常量池扰动默认开启，不影响体积。

### Q：能和源码映射（Source Map）一起用吗？

目前暂不支持。产物的 sourcemap 为 `null`，虚拟化发生在构建时的 transform/loader 阶段，错误堆栈指向字节码指令而非原始源码行号。发布前请在测试环境验证产物行为。

---

## 相关链接

- [快速开始](./getting-started.md) - 快速上手 Byteveil
- [名词解释](./glossary.md) - 专业术语定义
- [语法支持](./supported-syntax.md) - 查看哪些语法可以被虚拟化
- [架构设计](./architecture.md) - 深入了解编译器流水线和运行时架构
- [命令行（CLI）](./cli.md) - 命令行工具使用说明
- [编程式 API](./api.md) - 通过 Node.js API 调用 Byteveil
