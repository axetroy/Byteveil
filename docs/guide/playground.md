# 在线 Playground

下面的 Playground 在浏览器本地运行 `byteveil`：输入 JavaScript、生成虚拟化产物，并直接执行产物查看 `console` 输出。代码不会上传到任何服务器。

<Playground />

## 说明

- **输入**：带 `// @virtualize` 的函数会被虚拟化。可以修改代码后重新运行。
- **随机种子**：控制 Opcode 随机化与常量池扰动；相同种子得到相同产物。
- **保留原生**：勾选后，无法编译的候选会保留原实现，而不是让构建失败。
- **运行输出**：Playground 使用 `format: "iife"` 生成产物，并把完整的 `createRuntime` 注入执行作用域，因此可以直接观察运行结果。

::: warning 演示环境
Playground 使用完整运行时，并关闭了压缩。真实项目请通过 CLI / API 构建，让打包器按需引入运行时特性。
:::

## 本地体验

```bash
pnpm install
pnpm run docs:dev
```

访问终端输出的地址即可。文档站的默认语言跟随浏览器，可在导航栏切换中英文与明暗主题。
