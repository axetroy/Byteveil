# @byteveil/plugin

## 0.2.0

### Minor Changes

- ac0c6fa: 虚拟化函数现在可以读写宿主作用域里的模块顶层绑定

  - 新增 `hostBindings` 选项（默认 `"bridge"`）：为被引用到的模块顶层 `const` / `let` / `var` / `function` / `class` / `import` 生成 getter / setter，读写直达原绑定；`const` 与 `import` 的写入仍抛 `TypeError`，TDZ 语义不变
  - 行为变化：这些名字此前在运行期抛 `ReferenceError`；`import` 绑定此前是取值快照，虚拟化函数内的写入会静默写进桥接对象而不同步到模块
  - 新增诊断：`BYV106`（已桥接的宿主绑定）、`BYV107`（源码里有同名声明但没有桥接）、`BYV108`（引用了外层函数作用域内的绑定，无法桥接）
  - 外层函数作用域里的参数与局部变量无法桥接（每次调用都有自己的绑定），现在在构建期被拒绝，而不是等到运行期抛 `ReferenceError`；`fallback: "native"` 只回退该目标
  - `hostBindings: "off"` 保留旧行为；`"error"` 在检测到宿主绑定引用时中断构建
  - CLI 新增 `--host-bindings <mode>`（`bridge` / `off` / `error`）
  - 修复：裸标识符 `delete name` 在指向宿主绑定时原本返回 `true`，现在与原生一致返回 `false`，绑定保留
  - 修复：产物辅助变量（`__bv_globals` / `__bv_opts` / `__bv_bridge_error`）现在按源码已有顶层名避让，不再与用户声明撞名导致整份产物语法错误；源码里引用到但没声明的全局名也计入避让集合，产物不再遮蔽用户本来读的全局变量；只引用（未声明）`createRuntime` 时仍注入运行时 import 与 `__byteveil` 初始化，但导入改用别名（`import { createRuntime as createRuntime1 }`），不再遮蔽源码读的那个全局
  - 修复：`inlineRuntime` 内嵌运行时的包装变量（`__bv_createRuntime`）也参与避让，不再遮蔽源码中同名的全局引用；`inlineRuntimeRange()` 仍能定位避让后的运行时段
  - 产物必须与这些声明留在同一模块作用域，打包器拆 chunk 或提升声明会让桥接失效；此时读取或写入会抛带绑定名的 `ReferenceError`（`host binding "名字" is unreachable from the bridge`），不再是一句无法定位的 `name is not defined`，也不会静默创建全局属性

- cafaf0d: 破坏性变更：运行时不再树摇 / 按需裁剪，只提供完整的运行时。

  此前编译器按产物用到的 Opcode 推断「可选特性集合」，插件再据此从
  `runtime/core` 与各 `runtime/features/*` 模块组合出一个定制入口。这套契约要由
  编译器、插件、CLI 和文档共同维护，漏登记一项新语法就会让产物在用户机器上因
  invalid opcode 失败。现在运行时启动时一次性装配全部特性，产物只需一个入口。

  移除的 API 与入口：

  - `@byteveil/core/runtime/core`、`byteveil/runtime/core`
    （`createCoreRuntime`）、`byteveil/runtime/features/*`。
  - `features.ts` 及其导出的 `RuntimeFeatureSet`、`RuntimeFeatureKey`、
    `RuntimeFeatureDef`、`RUNTIME_FEATURES`、`collectRuntimeFeatures`、
    `emptyRuntimeFeatures`。
  - 指令表的 `OptionalFeature`、`OpcodeOwner`、`FEATURE_OWNERS`、`opcodeOwner()`、
    `featureOpcodes()`；`CreateRuntimeOptions.features`。
  - `obfuscate()` 返回值中的 `runtimeFeatures` 字段。

  `obfuscate()` 与构建插件统一引用 `byteveil/runtime`；需要自定义运行时模块时
  仍可用 `runtimeSpecifier`。代价是产物体积不再享受特性裁剪带来的约 11% 缩减，
  换来的是「产物一定能跑」的单一契约：不再有按特性组合出的入口漂移。

- 3da61d6: 破坏性变更：运行时输出改用单个 `runtime` 选项

  `emitRuntimeImport`、`inlineRuntime`、`runtimeSource`、`runtimeSpecifier` 四个字段组合出多种状态，非法组合只能在运行期报错。现在合并成一处判别联合：

  - `runtime: { mode: "none" }`（默认）：不写入运行时，使用方自行提供 `createRuntime`
  - `runtime: { mode: "import", specifier? }`：产物头部写入 `import`，仅 `format: "module"` 可用
  - `runtime: { mode: "inline", source }`：前置打包好的运行时，产物自包含

  迁移：`emitRuntimeImport: true` → `runtime: { mode: "import" }`；`inlineRuntime: true, runtimeSource: xs` → `runtime: { mode: "inline", source: xs }`。

  `runtime.source` 必须是可以直接前置的脚本（不能带 `export`）：以前按行剥离 `export` 语句，遇到字符串或注释里的同形内容会误伤，现在直接报错并提示用 `format: "iife"` 打包。

  插件配置新增显式的 `runtimeSpecifier`（原先经 `ObfuscateOptions` 透传），插件固定以 `import` 方式写入运行时。

### Patch Changes

- 407ea91: 产物头部写入稳定标记，下游不再解析生成的变量名

  - 新增导出 `PRODUCT_MARKER`（`/* byteveil:v1 */`）：改写过的产物以它开头
  - 新增导出 `MISSING_RUNTIME_MARKER`：源码自带 `createRuntime` 绑定、产物没有初始化行时写入
  - 构建插件改用这两个标记判断「已处理」与「缺少运行时」，不再正则匹配 `__byteveil` 与 `createRuntime`
  - `inlineRuntimeRange()` 改用标记确认运行时段，去掉对包装变量名的形状校验
  - 新增导出 `RUNTIME_MARKER`：运行时入口文件自带 `/* byteveil:runtime */`，构建插件据此跳过运行时自身，不再用 `import.meta.resolve` 与 realpath 推断安装目录

- Updated dependencies [d6882a6]
- Updated dependencies [72c5697]
- Updated dependencies [51a20b4]
- Updated dependencies [368b4fb]
- Updated dependencies [ac0c6fa]
- Updated dependencies [28bef75]
- Updated dependencies [402c05e]
- Updated dependencies [a66c621]
- Updated dependencies [3892eb4]
- Updated dependencies [407ea91]
- Updated dependencies [cafaf0d]
- Updated dependencies [3da61d6]
  - byteveil@0.4.0
  - @byteveil/core@0.4.0

## 0.1.3

### Patch Changes

- Updated dependencies [bf385ab]
- Updated dependencies [8387f7c]
- Updated dependencies [48e2154]
- Updated dependencies [e540ca5]
- Updated dependencies [40ca7ac]
- Updated dependencies [23200c9]
- Updated dependencies [8f4efb9]
- Updated dependencies [8db9ef4]
- Updated dependencies [33b6513]
- Updated dependencies [f5ae983]
- Updated dependencies [083ee29]
- Updated dependencies [3adcbe5]
- Updated dependencies [4edf49a]
- Updated dependencies [040227d]
- Updated dependencies [bf12805]
- Updated dependencies [f3f5a03]
- Updated dependencies [2f9b333]
- Updated dependencies [11b8c2b]
- Updated dependencies [4e6daeb]
- Updated dependencies [024ba37]
- Updated dependencies [762b2a4]
- Updated dependencies [0f3e737]
- Updated dependencies [77db231]
- Updated dependencies [946ec34]
- Updated dependencies [6bf604f]
- Updated dependencies [a38f59b]
  - @byteveil/core@0.3.0
  - byteveil@0.3.0

## 0.1.2

### Patch Changes

- Updated dependencies [e2ad667]
- Updated dependencies [03f5919]
- Updated dependencies [d81a999]
- Updated dependencies [9c4b088]
- Updated dependencies [3f3acad]
- Updated dependencies [393ccab]
- Updated dependencies [ffc101b]
- Updated dependencies [15e520d]
- Updated dependencies [1c7488c]
- Updated dependencies [218f847]
- Updated dependencies [393ccab]
- Updated dependencies [a4cdf2f]
- Updated dependencies [5080575]
- Updated dependencies [4fb5c3f]
- Updated dependencies [1c868f7]
- Updated dependencies [6520679]
- Updated dependencies [171308e]
- Updated dependencies [8f39f00]
- Updated dependencies [7182738]
- Updated dependencies [0a08bde]
- Updated dependencies [b07ad06]
  - @byteveil/core@0.2.0
  - byteveil@0.2.0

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
