---
"@byteveil/core": minor
"@byteveil/plugin": minor
"byteveil": minor
---

新增模块体虚拟化模式：保留 ESM 的 `import` / `export` 声明，把其余顶层语句整体编译进 VM

- `obfuscate()` 新增 `moduleBody: true`，适合希望保护整个模块逻辑、同时让打包器正常处理模块依赖的场景；顶层变量、函数、类与导出声明（含默认导出）统一进入虚拟机，仅保留 `import` / 导出子句，宿主与 VM 通过活绑定桥接共享同一份绑定
- 顶层 `let` / `const` / `class` 使用哨兵值保留 TDZ：声明前读取或写入抛与宿主一致的 `ReferenceError`，声明后写入 `const` 抛 `TypeError`；声明之后的静态 `const` 写入在构建期拒绝，初始化器中的闭包继续捕获宿主活绑定
- `@byteveil/core` 同时导出纯文本预处理器 `rewriteModuleBody()`，可独立使用
- 支持解构声明、导出别名、`export { x }` 子句导出与 `export { a as b } from "m"` 等完整模块语法
- 顶层 `await` / `arguments` / `yield` 与声明之后可静态识别的 `const` 写入（正确排除函数、块、类静态块与 `switch` 的同名遮蔽）会在构建期以 `BYVM001` 明确拒绝而不是静默改写
- 顶层块 / 循环里的 `var`、非导出类声明与函数声明自绑定按模块绑定语义提升；`@byteveil/plugin` 透传 `moduleBody`，CLI `build` 新增 `--module-body`
- 修正解构赋值目标未登记为未解析引用，导致宿主绑定桥接缺失的问题；同时修正宿主桥接 setter 参数与被桥接绑定同名导致写入丢失的问题
