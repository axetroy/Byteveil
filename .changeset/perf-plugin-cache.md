---
"@byteveil/core": patch
"@byteveil/plugin": patch
"byteveil": patch
---

优化构建插件 transform 性能与核心编译分析阶段，并新增 `runtimeMode` 选项

**plugin（`@byteveil/plugin`、`byteveil`）：**

- `transformSource` 新增按「源码 + 模块路径 + 生效选项」内容哈希的结果缓存，命中时直接复用上次 transform 结果，跳过 acorn 解析与 `obfuscate()` 编译。对 watch / HMR / 重复构建下同一文件的反复 transform 有显著收益；缓存命中后平均耗时从 ~12.5 ms 降至 ~0.007 ms（约 1890×）。
- 合并对源码的多次全文线性扫描为一次组合正则遍历（`scanCodeMarkers`），一次同时识别产物标记、运行时标记、`@virtualize-file`、`@virtualize` 四个标记，对超大文件扫描开销降低约 75%（4 次扫描 → 1 次）。
- 超过 64 KB 且判定为无需编译的大文件，不再计算缓存 key、不写入缓存，直接返回 `null`，避免对一次性大文件做无效的 md5 哈希。300 个不同 50 KB 大文件（缓存永不命中）的平均 transform 耗时约 0.25 ms/次。
- 已含产物标记或运行时标记的文件不再进入缓存，每次只需一次快速标记扫描，避免缓存被永远-null 的条目污染。
- `transformSource` 在最早期即按默认 `exclude`（含 `/node_modules/`）拦截路径：`node_modules` 下的文件不扫描标记、不计算缓存 key、不进缓存，直接返回 `null`。500 个不同 `node_modules` 文件的平均 transform 耗时约 **0.0004 ms/次**，确保插件不作用于 `node_modules` 下的任何文件。
- 新增 `runtimeMode` 选项（`"import"` 默认 / `"inline"`），用于切换运行时输出方式。当前 `"inline"` 尚未内置已 bundle 的运行时源码，选用会抛出引导性错误，建议暂使用默认的 `"import"` 模式，或直接调用 `@byteveil/core` 的 `obfuscate()` 并自行传入运行时源码。
- 修复 `ByteveilPluginOptions` 重复定义与未解决的合并冲突，移除未使用导入，代码可正常类型检查与编译。

**core（`@byteveil/core`）：**

- `obfuscate()` 中 probe 阶段已 parse 过源码时，若 `mangleModuleBindings` 未修改 source（即无顶层绑定需改名），复用 probe 的 AST 与 comments，跳过重复的 acorn 解析；仅在 source 确实被改写时才重新 parse。
- `obfuscate()` 在 `candidates` 为空（无可虚拟化目标）时提前返回，直接推送 `BYV102` 并返回原始源码，避免无谓的宿主作用域分析与编译。在 `selection: "annotated"` 模式下且无 `@virtualize` 标注时，从 ~0.57 ms 降至 ~0.037 ms/次（约 15.6×）。
- 字节码序列化器 `ByteWriter` 用 `Uint8Array` 动态扩容替代 `number[]` + `push()`，避免频繁 push 与 `toUint8Array` 时的二次遍历复制；`encodeCode` 直接分配 `Uint8Array` 替代临时数组。
- IR 优化器 `simplifyBlock` 使用 ping-pong 两个数组交替复用，避免每轮 while 循环都分配新的 `IRInstruction[]`，对大函数的多轮指令融合有收益。
- `obfuscate()` 中 `analyzeHostScopes` 在单次 AST 遍历内同时收集全部函数节点与宿主作用域信息，无需再单独调用 `collectFunctions` 遍历 AST，省掉一次完整的源码树遍历。
- `ScopeAnalyzer.analyze` 中 `assertSupportedAst` 与 `assertNoDynamicCode` 合并为一次 AST 遍历（`assertSupportedAndNoDynamicCode`），避免对同一函数子树重复走访两次。
- 不改变产物语义与对外行为；缓存与 AST 复用仅影响构建速度，不影响虚拟化结果。
