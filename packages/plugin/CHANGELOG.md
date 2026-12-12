# @byteveil/plugin

## 0.1.2

### Patch Changes

- Updated dependencies [15e520d]
  - @byteveil/core@0.1.2
  - byteveil@0.1.2

## 0.1.1

### Patch Changes

- 1ec17b7: 修复 Test262 暴露的语义缺口并加固构建插件

  - `core`：修复异步生成器 `yield*` 代理、`super` 属性访问与调用，以及 `for` 循环 `let` 每轮绑定与异步任务调度顺序，恢复后不再错用上一轮的绑定槽位。
  - `plugin`：默认只虚拟化 `@virtualize` 标注的函数，未标注的模块原样透传，不再因箭头函数等不可编译构造中断构建。
  - `plugin`：匹配模块前剥离查询串，`?raw` / `?url` / `?worker` 等资源查询直接跳过；运行时目录在 `node_modules/byteveil` 与 `@byteveil/*` 下也能识别，避免把运行时自身再虚拟化一次。
  - `plugin`：注入运行时 import 时保留 `#!` 首行，重复转换幂等；只接受 `module` 输出格式；诊断转为打包器警告，编译失败的错误信息带上模块路径。
  - `plugin`：loader 改为在其他 loader 之后执行并声明 `cacheable`，JSX / TS 源文件可先用前置 loader 转成 ESM 再虚拟化。
  - `plugin`：配置类型收窄为 `Omit<ObfuscateOptions, …>`，`emitRuntimeImport`、`inlineRuntime`、`runtimeSource`、`bytecode`、`functionId`、`globalCode` 传入即类型错误，不再静默失效。

- Updated dependencies [1ec17b7]
  - byteveil@0.1.1
  - @byteveil/core@0.1.1

## 0.1.0

### Minor Changes

- 2bcdebb: 首个公开版本 0.1.0。发布编译器流水线、基于栈的 VM 运行时、CLI 与构建插件，支持选择性字节码虚拟化，内嵌运行时可在无 byteveil 环境下独立运行。

### Patch Changes

- Updated dependencies [2bcdebb]
  - @byteveil/core@0.1.0
  - byteveil@0.1.0
