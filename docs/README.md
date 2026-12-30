# 文档索引

Byteveil 是一个 JavaScript 字节码虚拟化 / 混淆引擎。它把受限的 JS 函数子集编译为自定义字节码，并嵌入一个基于栈的 VM Runtime，使受保护逻辑在自包含的 `.js` 文件中运行。

在线文档站（GitHub Pages）：<https://axetroy.github.io/Byteveil/>（英文：<https://axetroy.github.io/Byteveil/en/>）。本目录是 VitePress 源文件，入口页面与侧边栏见 [`.vitepress/config.ts`](./.vitepress/config.ts)。

## 仓库用途与价值

Byteveil 的核心目标是**提高静态分析成本**，而不是提供密码学意义上的机密性。它适用于以下场景：

- **前端代码保护**：将 Web 应用中的核心算法、License 校验、防刷逻辑编译为字节码，使静态分析工具更难直接读懂原始逻辑。
- **Node.js 产物加固**：在打包时把敏感业务规则虚拟化，提高逆向成本。
- **选择性虚拟化**：通过 `// @virtualize` 注释只对选中函数做字节码化，其余代码保持原生，兼顾性能与保护强度。
- **构建流水线集成**：通过 Vite / Rollup / Webpack 构建插件，在打包阶段自动完成虚拟化与产物替换。

## 文档导航（中文）

| 文档                                    | 说明                                          |
| --------------------------------------- | --------------------------------------------- |
| [快速开始](./guide/getting-started.md)  | 安装、标记函数、CLI 与 API 构建的最小路径     |
| [命令行（CLI）](./guide/cli.md)         | 所有 `byteveil` 命令与参数                    |
| [编程式 API](./guide/api.md)            | `obfuscate()` 的完整选项、返回值与进阶入口    |
| [构建插件](./guide/plugin.md)           | 接入 Vite / Rollup / Webpack                  |
| [语法支持](./guide/supported-syntax.md) | 按 ECMAScript 版本的支持矩阵与明确边界        |
| [名词解释](./guide/glossary.md)         | 面向普通开发者的专业术语解释                  |
| [常见问题（FAQ）](./guide/faq.md)       | 使用与排障问题                                |
| [架构概览](./guide/architecture.md)     | 编译器流水线与运行时模型                      |
| [性能基准](./guide/benchmark.md)        | VM 执行性能与产物体积随提交的变化趋势         |
| [在线 Playground](./playground.md)      | 浏览器内生成并运行虚拟化产物                  |
| [架构设计](../DESIGN.md)                | 编译器流水线、IR、VM Runtime 与输出格式的全貌 |

英文文档位于 [`en/`](./en/index.md)，与中文页面一一对应。

## 仓库结构

```
packages/
├── core/            # @byteveil/core：编译器流水线与公共 API
├── cli/             # byteveil：CLI 与公共 API 再导出
└── plugin/          # @byteveil/plugin：Vite / Rollup / Webpack 构建插件
tests/               # 单元、集成、差分测试
benchmarks/          # 性能基准
docs/                # 本文档站点（VitePress）
```

更多细节见：

- [项目进度与路线图](../ROADMAP.md)
- [GitHub Issues](https://github.com/axetroy/Byteveil/issues)
