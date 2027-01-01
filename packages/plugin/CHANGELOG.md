# @byteveil/plugin

## 1.0.0

### Major Changes

- 981d188: 重构构建插件配置 `ByteveilPluginOptions`，剔除在构建场景下不生效的编程式选项，并合并运行时相关字段：
  
  - 剔除 `format` / `sourceType` / `ecmaVersion` / `functionName` / `selection` / `aggregate` / `moduleBody` / `runtimeMode` / `runtimeSpecifier`：这些字段在插件内部固定或不适用，保留在类型中只会造成误导。
  - 新增 `runtime`：合并原 `runtimeMode` + `runtimeSpecifier`，值为 `{ mode: "import", specifier? }` 或 `{ mode: "inline", source }`，与 `@byteveil/core` 的 `RuntimeOutput` 保持一致。
  - 新增 `cache` / `maxCacheSize`：控制 transform 结果缓存的开关与上限。
  - 新增 `onDiagnostic`：接收所有编译诊断（含 info），未配置时保持原有行为（warning 透传给打包器）。
  
  这是一个破坏性变更，直接传入已剔除的字段会导致类型错误。

### Minor Changes

- d6e79a9: 常量池扰动默认开启
  
  - `obfuscation.constantPoolShuffle` 默认值由 `false` 改为 `true`，常量池默认按 `seed` 打乱；显式传 `false` 可关闭。
  - CLI 新增 `--no-constant-pool-shuffle`，用于关闭常量池扰动。
  - 显式传入 `seed: 0` 时按 0 执行，不再套用混淆默认种子。
- 658944f: 新增 Rolldown、Rspack 与 esbuild 构建工具适配：
  
  - `byteveilPlugin()` 现支持 Rolldown（与 Vite / Rollup 共用）。
  - 新增 `ByteveilRspackPlugin`，复用 Webpack 插件与 loader 实现。
  - 新增 `byteveilEsbuildPlugin()`，在 `onLoad` 阶段虚拟化模块，必要时按需先转译 TypeScript / JSX；esbuild 为可选 peer dependency。

### Patch Changes

- 3a840b6: 修正 arguments 对象的性能回退
  
  - 对只读取 arguments 属性的函数使用轻量等价对象，避免每次调用构造完整描述符对象
  - 其余场景的纯 JS 回退对象也改用定长字面量与复用描述符构造
  - 不使用 `eval` / `new Function`，不依赖 Node.js 或浏览器 API；严格 CSP 下语义不变
  - 无行为变化：arguments 的属性、映射、严格模式毒丸访问器与宿主桥接语义保持不变
- 9b8a4eb: 完善插件文档示例并移除未使用的 `@byteveil/core` 依赖。
- 37caef1: 修复 `include` / `exclude` 正则带 `g` 或 `y` 标志时命中结果交替的问题，匹配前统一重置 `lastIndex`；同时把转换缓存改为按最近使用顺序淘汰。
- b7035c8: 修复 `require("@byteveil/plugin")` 因 exports 缺少默认条件而报 `ERR_PACKAGE_PATH_NOT_EXPORTED` 的问题，并修正文档链接与过时说明。
- Updated dependencies [6f139cd]
- Updated dependencies [cc3e39e]
- Updated dependencies [7770440]
- Updated dependencies [5d27cda]
- Updated dependencies [e0a0a39]
- Updated dependencies [208b127]
- Updated dependencies [b7c8335]
- Updated dependencies [5e65533]
- Updated dependencies [4da9242]
- Updated dependencies [a724699]
- Updated dependencies [82ba250]
- Updated dependencies [d7aab98]
- Updated dependencies [fdce5b8]
- Updated dependencies [d5411bf]
- Updated dependencies [323697c]
- Updated dependencies [646bfb2]
- Updated dependencies [7292908]
- Updated dependencies [0b49d86]
- Updated dependencies [83a2895]
- Updated dependencies [b642329]
- Updated dependencies [d6e79a9]
- Updated dependencies [50fe742]
- Updated dependencies [7249698]
- Updated dependencies [3a840b6]
- Updated dependencies [bc227ed]
- Updated dependencies [0987b40]
- Updated dependencies [2aa8651]
- Updated dependencies [786d0c1]
- Updated dependencies [06fd032]
- Updated dependencies [c5cdace]
- Updated dependencies [3ab7b27]
- Updated dependencies [b1334e5]
- Updated dependencies [3026894]
  - byteveil@0.8.0

## 0.4.3

### Patch Changes

- b010378: 编译期消除可静态证明的 `extends` 构造器探测

  - `extends null` 与静态可证明必为构造器的父类表达式（类 / 普通函数表达式、从未改写且初值恒为构造器的局部词法 / 函数绑定）不再发射 `CHECK_CONSTRUCTOR`，省去每次类定义求值时的 Proxy `construct` 探测
  - 绑定改写（赋值、自增、解构写入、循环目标、与函数声明同名的 `var` 初始化）、可跨脚本改写的全局绑定及动态父类表达式一律保守保留运行时检查；异常与继承语义与原生保持一致

- 55a465d: 无私有名的类跳过品牌安装与登记，减少实例构造的 WeakMap 写入

  - 编译器判定类子树内无私有名、无 `super`、无动态计算键 / `__bvP*` 键访问时，判定为「无需品牌」：跳过构造器入口的 `INIT_BRAND` 与类方法 / 访问器的 `SET_HANDLE_BRAND`，改用新的 `MAKE_CLASS_NO_BRAND` / `MAKE_DERIVED_CLASS_NO_BRAND` 指令
  - 运行时据此跳过实例 / 类句柄的品牌登记与类私有名作用域登记，`new` 与 `super()` 构造不再为每个实例写 WeakMap；语义不变的类行为保持一致
  - 字节码格式版本升至 22
  - 基准实测（修改前 → 后）：`class-basic` 635.98 → 485.50 ms（0.76×）、`class-inherit` 862.79 → 735.72 ms（0.85×）；其余场景在噪声内，无回退

- c885cfd: for-of 循环头跳过迭代器临时槽的 TDZ 检查

  - 编译期证明 `ITERATOR_NEXT` 的迭代器与 `next` 两个临时槽在循环前置块已初始化且循环内不再改写后，发射无检查变体 `ITERATOR_NEXT_UNCHECKED`；运行时直接读取 `cell.value`，每轮省去两次 `initialized` 检查。无法证明的场景保留原指令与检查。
  - 数组快速路径不再读取 `next` 槽（只读其操作数下标），字节码格式版本升至 24。

- 86f34b4: for 循环回边分支方向反转，热循环每轮省去无条件回跳

  - 循环回边融合指令 `inc-cmp-local` / `inc-cmp-local-prop-const` 改为「比较为真直接跳回循环体、为假落到循环出口」，原先每轮迭代末尾紧跟的无条件 `JUMP_SHORT` 不再生成；比较语义（含 NaN 与强制转换）保持不变。
  - 回边对应的 `INC_CMP_*` 字节码跳转极性同步反转，字节码格式版本升至 25。

- 19b43e9: 私有成员可见性深度静态化与常量键前缀分类

  - 编译器在访问点计算私有名所属词法类深度，编入 `GET_PRIVATE` / `SET_PRIVATE` / `INIT_PRIVATE` / `HAS_PRIVATE` 的第 2 个操作数；运行时沿 `ClassScope.parent` 精确走该深度后直接比较目标作用域，不再遍历整条作用域链。字节码格式版本升至 23。
  - 常量池在加载期一次性分类 `__bvP*` 私有 mangled 键，常量键属性读取热路径改用 O(1) 标志表查询取代每次 `startsWith`；动态键保留原运行时判定，与同形字符串键行为保持一致。

- Updated dependencies [fadba82]
- Updated dependencies [ecebf38]
- Updated dependencies [0d2af7b]
- Updated dependencies [2e6eedb]
- Updated dependencies [9c1fda0]
- Updated dependencies [b1fde55]
- Updated dependencies [f1e2e81]
- Updated dependencies [2c620ef]
- Updated dependencies [aa38e83]
- Updated dependencies [b010378]
- Updated dependencies [b60e871]
- Updated dependencies [55a465d]
- Updated dependencies [7aa4ed7]
- Updated dependencies [8697f44]
- Updated dependencies [f4ebc52]
- Updated dependencies [60e127b]
- Updated dependencies [aa3beac]
- Updated dependencies [982b1d8]
- Updated dependencies [d887a0b]
- Updated dependencies [5a727a4]
- Updated dependencies [ca70c62]
- Updated dependencies [014b9e5]
- Updated dependencies [c885cfd]
- Updated dependencies [c7a79e2]
- Updated dependencies [86f34b4]
- Updated dependencies [82fb18b]
- Updated dependencies [b72741f]
- Updated dependencies [26e930f]
- Updated dependencies [a47e1ba]
- Updated dependencies [19b43e9]
- Updated dependencies [d9842d7]
- Updated dependencies [0ea5105]
- Updated dependencies [4309516]
- Updated dependencies [5f5998b]
- Updated dependencies [eb2b09d]
- Updated dependencies [93bb8dd]
- Updated dependencies [a38f5ac]
- Updated dependencies [8cb9066]
- Updated dependencies [70567a7]
- Updated dependencies [887144f]
- Updated dependencies [6107827]
- Updated dependencies [fbcdaef]
- Updated dependencies [3417368]
- Updated dependencies [5227058]
- Updated dependencies [3d6d9a4]
- Updated dependencies [cee81a3]
- Updated dependencies [b6f72cd]
- Updated dependencies [0667565]
- Updated dependencies [42deed6]
- Updated dependencies [1002c3c]
- Updated dependencies [3340b8b]
- Updated dependencies [c29f9d7]
  - @byteveil/core@0.7.0
  - byteveil@0.7.0

## 0.4.2

### Patch Changes

- b3f26e4: 优化构建插件 transform 性能与核心编译分析阶段，并新增 `runtimeMode` 选项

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

- Updated dependencies [15f49c7]
- Updated dependencies [076ff24]
- Updated dependencies [e27f963]
- Updated dependencies [43f930b]
- Updated dependencies [7ef1050]
- Updated dependencies [725404d]
- Updated dependencies [2d1b1dd]
- Updated dependencies [b3f26e4]
- Updated dependencies [7d49340]
- Updated dependencies [3dab8a0]
- Updated dependencies [dd9f1fd]
  - byteveil@0.6.0
  - @byteveil/core@0.6.0

## 0.4.1

### Patch Changes

- Updated dependencies [98f6ce9]
- Updated dependencies [4f495f7]
- Updated dependencies [18c06c0]
- Updated dependencies [9a0d9ab]
- Updated dependencies [adb56c8]
- Updated dependencies [0687e4f]
  - @byteveil/core@0.5.1
  - byteveil@0.5.1

## 0.4.0

### Minor Changes

- e205a0b: 新增 `includeMode` 选项，让命中 `include` 的文件可以选择虚拟化范围。默认 `"whole-file"` 保持原有行为：整文件虚拟化，不需要注释；设为 `"annotated"` 后，文件进入编译但只虚拟化带 `/* @virtualize */` 标注的函数，其余函数保持原生。

  这样可以按目录或扩展名（例如 Vue / React 等框架文件的 `include: [/\.vue$/]`）圈定处理范围，再逐函数决定是否保护，而不必把整个文件都虚拟化。`@virtualize-file` 文件级标注不受影响，始终整文件虚拟化。

## 0.3.0

### Minor Changes

- 94a97c3: 新增模块体虚拟化模式：保留 ESM 的 `import` / `export` 声明，把其余顶层语句整体编译进 VM

  - `obfuscate()` 新增 `moduleBody: true`，适合希望保护整个模块逻辑、同时让打包器正常处理模块依赖的场景；顶层变量、函数、类与导出声明（含默认导出）统一进入虚拟机，仅保留 `import` / 导出子句，宿主与 VM 通过活绑定桥接共享同一份绑定
  - 顶层 `let` / `const` / `class` 使用哨兵值保留 TDZ：声明前读取或写入抛与宿主一致的 `ReferenceError`，声明后写入 `const` 抛 `TypeError`；声明之后的静态 `const` 写入在构建期拒绝，初始化器中的闭包继续捕获宿主活绑定
  - `@byteveil/core` 同时导出纯文本预处理器 `rewriteModuleBody()`，可独立使用
  - 支持解构声明、导出别名、`export { x }` 子句导出与 `export { a as b } from "m"` 等完整模块语法
  - 顶层 `await` / `arguments` / `yield` 与声明之后可静态识别的 `const` 写入（正确排除函数、块、类静态块与 `switch` 的同名遮蔽）会在构建期以 `BYVM001` 明确拒绝而不是静默改写
  - 顶层块 / 循环里的 `var`、非导出类声明与函数声明自绑定按模块绑定语义提升；`@byteveil/plugin` 透传 `moduleBody`，CLI `build` 新增 `--module-body`
  - 修正解构赋值目标未登记为未解析引用，导致宿主绑定桥接缺失的问题；同时修正宿主桥接 setter 参数与被桥接绑定同名导致写入丢失的问题

- 94a97c3: 构建插件移除 `selection` 与 `test` 选项，并新增文件级 `@virtualize-file` 整文件虚拟化

  - **破坏性变更**：`@byteveil/plugin` 移除 `selection` 和 `test` 选项，只保留 `include` / `exclude` 选择文件；不再默认匹配所有 `.js` / `.mjs`，没有标注且未命中 `include` 的文件不处理
  - 命中显式 `include` 的文件直接整文件虚拟化，不要求注释
  - 新增文件级 `/* @virtualize-file */` 标注：默认候选 `.js` / `.mjs`（仍排除 `node_modules`）带该标注时整文件虚拟化
  - 未命中文件时仍支持函数级 `/* @virtualize */`：只虚拟化被标注的函数，其余保持原生
  - 修正 `@virtualize-file` 被函数级指令解析误认为 `@virtualize` 的问题

### Patch Changes

- 2ed2c17: 合并宿主绑定桥接的重复生成代码：把错误包装、TDZ 检查和 const 写入检查收敛到一个 `__bv_bridge` 辅助函数，每个绑定只保留简短的 getter/setter 回调，减小虚拟化产物体积；运行时行为与错误信息不变，并继续避让同名用户标识符。
- 95f810f: 模块体虚拟化只把导出绑定提升到宿主层，非导出的顶层变量、函数与类留在虚拟函数内部作为 VM 局部绑定，不再生成对应的宿主声明与桥接代码，减少内部名称与实现细节暴露；导出绑定的活绑定、TDZ 与错误语义保持不变。
- 5a7d3ef: 压缩模块体虚拟化的生成代码：`__bv_init` 从逐绑定 `if` 改为 `switch`，顶层解构声明的属性 setter 提取为共享的 `__bv_pattern` 辅助函数，减少重复代码和产物体积；运行行为保持不变。
- Updated dependencies [77f392c]
- Updated dependencies [a9f5011]
- Updated dependencies [0986164]
- Updated dependencies [2ed2c17]
- Updated dependencies [dc34b99]
- Updated dependencies [40d4df9]
- Updated dependencies [2a3babf]
- Updated dependencies [d4c9ded]
- Updated dependencies [95f810f]
- Updated dependencies [5a7d3ef]
- Updated dependencies [94a97c3]
- Updated dependencies [94a97c3]
- Updated dependencies [b731fad]
  - @byteveil/core@0.5.0
  - byteveil@0.5.0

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
