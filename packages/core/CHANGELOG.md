# @byteveil/core

## 0.2.0

### Minor Changes

- 171308e: 不再支持 `eval` 与 `Function` 构造器（不兼容变更）

  - 引用 `eval`（直接或间接）或调用 / 构造 `Function` 的函数不再虚拟化：默认直接报错，`fallback: "native"` 时保留原生实现并给出 `BYV101` 诊断
  - 编译期新增 `DynamicCodeError`（`BYV103`）并对外导出，携带触发拒绝的源码偏移，便于集成方区分「不支持的动态代码」与其它编译失败
  - `findVirtualizationCandidates` 的候选报告同样把这类函数标为不可虚拟化，不必等到编译才暴露原因
  - 运行期动态取得的 `eval` / `Function`（如 `globalThis["ev" + "al"]`）由 VM 调用守卫抛 `EvalError`；`Reflect.apply`、`Function.prototype.call` 这类绕过身份检查的反射路径不在保证内
  - 删除字符串字面量直接 eval 的编译期内联，以及随之失去意义的字节码指令 `EVAL_ENTER` / `DECLARE_EVAL_GLOBAL_VAR` 与运行时状态（eval 作用域编号、模板缓存按执行实例隔离、eval 引入的全局 var 名表、严格 eval 的独立变量环境）
  - 删除仅供内联 eval 使用的 `ParseOptions.checkPrivateFields`

  原因：完整的 `eval` 需要运行时可变环境记录（调用时新增绑定，并被此前创建的闭包动态看到），与「扁平 Cell 数组 + 静态绑定解析」的编译模型冲突。此前只内联参数为字符串字面量的直接 eval，其余形态交给宿主后既看不到 VM 局部变量（语义错误），又让代码以原生方式运行（绕过保护）。现在整体拒绝，边界更可预测。

### Patch Changes

- e2ad667: fix(core): 简单成员赋值的属性键转换推迟到 PutValue

  `base[expr] = value` 此前在求值 LHS 时就做 base 空值检查与 ToPropertyKey，
  导致 `base = null` 或键对象 `toString` 抛错时，RHS 尚未求值就报错，与规范
  （AssignmentExpression → PutValue 才执行 ToObject / ToPropertyKey）不符。
  简单赋值改为只求值键表达式并保留原始值，由 set-property 在 RHS 求值后
  完成转换；复合赋值 / 逻辑赋值 / 更新表达式仍复用 prepare-ref-key。

- 03f5919: `for await...of` 遇到只有 `Symbol.iterator` 的对象时，改为按规范包装 AsyncFromSyncIterator：
  `next()` 返回 Promise，并在包装层解包 `IteratorResult.value`，使 constructor 读取与微任务节拍与原生一致。
- d81a999: 异步任务泵改为「一个泵一个 Promise」，await 的微任务与 Promise 观察次数与原生一致

  - 旧实现每轮唤醒都新建一个 idle promise 再用 `await` 等待，收尾再用 `.finally`：
    `await` 会走 PromiseResolve、`.finally` 会走 SpeciesConstructor，两者都读
    `constructor`。用户改写 `Promise.prototype.constructor`（或在 await 前后统计
    微任务）时，能观察到原生没有的额外读取与额外一个微任务
  - 现在泵在启动时建一个 promise，全部任务结束时一次性 resolve，不再有每轮唤醒的
    promise 分配，也不再需要 `.finally` 收尾
  - 修复后 `await 42`、`await {…}`、`await somePromise` 的 constructor 读取次数与
    then 调用次数与原生完全一致（此前分别多 3 / 3 / 4 次读取，且会原地调用一次
    then 走 thenable 路径）
  - Test262：for-await-of 的 ticks/constructor 用例 3 例中 2 例转为通过，
    pass 17067 → 17069，无新增失败

- 9c4b088: 修公共实例字段初始化的语义：字段声明改用 `CreateDataPropertyOrThrow`（DefineField）定义自有属性，不再走 `[[Set]]`。父类原型上的同名 setter 不会被触发，`__proto__` 字段也建成普通自有属性而不再改写实例原型。
- 3f3acad: refactor(core): yield* 委托状态机拆为独立 delegation 特性

  委托状态机从解释器根目录迁入 features/delegation/，作为自包含的
  RuntimeFeature：op 74 由特性 handler 处理，恢复钩子经 resumeSites 查表调用，
  通过统一的 ctx.suspend / ctx.resumeState 挂起协议与核心交互。核心解释器
  不再认识 yield* 的续点与委托槽位。

- 393ccab: 修复 `delete super[expr]` 在 this 未初始化时的求值顺序

  派生构造器里 `super()` 之前执行 `delete super[expr]` 时，规范要求先取 this
  绑定并抛 `ReferenceError`，不再求值键表达式。此前先求值键表达式，会触发本应
  被跳过的副作用（例如 `super()` 调用）。

- ffc101b: 修复复合赋值与自增自减对计算属性键重复做 ToPropertyKey 的问题

  - `base[prop] += value`、`base[prop] &&= value`、`base[prop]++` 等读写同一引用的场景，现在先按规范顺序检查 base 是否为空，再把键转成 property key 并缓存，读取与写回复用同一个键，带 `toString` 副作用的键只转换一次
  - 新增 PREPARE_REF_KEY 指令承载上述检查与转换，避免把类型转换提前到 base 检查之前而改变抛错顺序
  - test262 语法层中相关用例全部通过；宿主 Node 尚未实现该规范语义时，VM 的正确行为不再被原生失败掩盖

- 15e520d: 修复 test262 暴露的异步生成器与 for 循环 let 绑定语义缺口

  - 异步生成器的 yield* 优先使用 Symbol.asyncIterator 协议，缺失时才回退到 Symbol.iterator，修复多条 async-gen-method 用例失败
  - 同步入口 spawn 的 async 任务自动启动任务调度泵，避免 for-await-of 用例因 async test timed out 失败
  - for (let/const i = ...) 的循环变量每轮迭代生成独立绑定，闭包捕获本轮值而非共享变量
  - 异步生成器完整实现 yield* 委托协议：AsyncFromSyncIterator（值先 await、done 先于 value 读取）、async 迭代器的 await 与 throw/return 委托、AsyncIteratorClose，以及 next/return/throw 请求串行队列
  - 异步生成器的 yield 值按 AsyncGeneratorYield 语义先 await；`.return(v)` 的值先 await（AsyncGeneratorAwaitReturn）；async 函数的 `return expr` 隐含 Await
  - `arguments = v` 与解构赋值中的 arguments 目标解析到隐藏 @arguments 绑定（此前被当作隐式全局写入而静默丢弃）
  - for await-of 不再对异步迭代器交出的 value 重复 await（只有同步回退路径按 AsyncFromSyncIterator 语义补一次），每轮迭代少一个 microtask，tick 顺序与原生一致
  - Await 改用内建路径：不读取可被改写的 `then`（实例自有或原型），并保留一次 PromiseResolve 的 constructor 查找；constructor / species getter 抛错按规范同步转入 async 函数体内的 catch
  - 异步生成器的请求队列在 settle 的同一个微任务里继续推进（AsyncGeneratorResumeNext），挂起期间到达的 next/return 不再晚一个 tick
  - async 生成器 yield* 在内层没有 return 方法时先把收到的 return 值 await 一次
  - IsConstructor 改用「代理目标 + construct 陷阱」判定，不再读取 `prototype`（`class X extends Base` 不再多余触发 prototype getter）
  - 生成器函数句柄改用「方法简写」创建，天然没有 [[Construct]]：`class X extends genFn {}`、`genFn.bind() {}` 之后再用作构造目标都按原生抛 TypeError
  - 静态私有字段的接收者必须是声明类本身：经 Proxy（外部 handler 下 CLASS_META 查不到）访问时不再放行
  - 命名类的内部类名绑定在整段类定义求值期间处于 TDZ：heritage 中的同名标识符解析到该绑定（`class x extends x {}` 抛 ReferenceError），heritage 里创建的闭包也在初始化后读到类句柄
  - 函数句柄标记改为自有属性判定（`Object.hasOwn`）：以句柄为原型的普通对象不再被误判为 VM 句柄，`new F()` 且 `F.prototype = 函数` 的实例调用时按原生抛 TypeError
  - 全局代码的 var / 函数绑定读取改走全局对象属性（与写入保持同一存储）：`this.x = 1; var x;` 之后标识符不再读到环境 Cell 里的 undefined；严格模式下 `x = (delete globalThis.x, 1)` 在 PutValue 阶段重新检查存在性并抛 ReferenceError
  - DECLARE_GLOBAL_VAR 不再抹掉已存在的属性值：对 contextified 宿主全局做部分 defineProperty 会把 `eval` 之类内建定义成 undefined，现在按原描述符完整重建，缺失时按宿主词法环境播种
  - super 的基对象与构造器改为每次现算（GetSuperBase / GetSuperConstructor）：`Object.setPrototypeOf(C, X)` 之后 `super()` 与 `super.x` 立刻跟随新原型，对象字面量方法仍按接收者取原型（品牌不是所属对象时退回 home）
  - `super.x = v` 在基对象为 null/undefined 时按 ToObject 语义抛 TypeError
  - 二次 `super()` 改为父构造器确实执行、再抛 ReferenceError（BindThisValue 在构造之后失败），错误可被派生构造器体内的 try/catch 捕获；派生构造器与捕获其环境的箭头闭包共享 [[thisBindingStatus]] 盒子，箭头逃逸后调用 `super()` 也能正确判定 this 是否已绑定
  - 只有 super() 压入的父构造器帧返回时才标记 this 已绑定：派生构造器体内任意函数（如 for-of 的 next()）返回不再把 this 误判为已绑定
  - 异常展开到处理器入口时清空操作数栈：表达式求值中途抛错残留的操作数不再被后续 return 当成返回值（严格模式下 `try { f(1, boom()) } catch {}` 曾让函数返回 `1`）
  - NamedEvaluation 为匿名类表达式推断的名字提前到类定义阶段：静态字段 / 静态块求值时 `this.name` 已经是推断名（`var C = class { static f = this.name }`）
  - 括号包裹的赋值目标不做命名推断：`(fn) = function(){}` 的函数名为空串（括号覆盖语法不是 IdentifierReference）
  - 对象字面量的方法 / 访问器标记为拥有 home 对象：方法体里的箭头闭包可以合法使用 `super.x`（基对象按接收者原型动态解析）
  - 对象 rest 改为真正的 CopyDataProperties：先 [[OwnPropertyKeys]] 再按顺序只对未被排除的键取 [[GetOwnProperty]]（被排除键不再触发 Proxy 的 gopd / Get，顺序也不再被排除集打乱）

- 1c7488c: fix(core): 修正 using / await using 的释放时机与 realm 内建

  - `await using` 的 Dispose 对 async-dispose 提示即使资源为空也要执行
    `Await(undefined)`，此前直接跳过导致后续语句仍留在同一 microtask；
  - `for (using x of ...)` 现在每轮迭代创建独立绑定并单独释放，不再共用一个槽位、
    也不会拖到循环结束才释放；
  - 补齐独立 realm 缺失的 `Symbol.dispose` / `Symbol.asyncDispose` 与
    `SuppressedError`，`using` 的释放协议在 `vm.createContext` 等新 realm 中可用；
  - 只有 `default`（或空）的 `switch` 补上入口跳转，此前整段 switch 及其后续
    语句会被判为不可达而丢失；
  - 严格模式对未声明标识符赋值按规范在 LHS 求值时就确定可解析性：未解析引用
    即使右值创建了同名属性也必须抛 ReferenceError。

- 218f847: 修复编译代码对 realm 全局词法绑定（宿主脚本声明的顶层 `let` / `const`）的写入

  - 严格模式下给这类绑定赋值不再误报 `ReferenceError`
  - 赋值写入 realm 的全局词法绑定，不再新建同名全局属性
  - 常量绑定赋值按规范抛 `TypeError`

- 393ccab: 修复全局 `var` 声明被原型链同名属性拦截的问题

  全局 var 绑定此前用 `in` 判断属性是否存在，`Object.prototype` 上继承来的
  `__proto__`、`toString` 等名字会被误判为已存在，导致不创建自有属性。现在按
  规范用自有属性判断（`HasOwnProperty`），`var __proto__ = 2` 等声明会正常
  创建全局数据属性。

- a4cdf2f: 修复严格入口的 `this` 绑定与 for 头部 var 提升

  - 生成调用包装器时，若目标函数是严格代码，包装器函数体也加 `"use strict"`，
    避免 `this` 在进入运行时前被替换成全局对象（`.call(undefined)` 现在保持
    undefined，符合模块顶层语义）。
  - 分析器把 `for` / `for-in` / `for-of` 头部的 `var` 也提升到函数作用域。
    此前循环前的同名引用会被当作未声明标识符，`globalCode: false` 时直接抛
    ReferenceError。

- 5080575: refactor(core): 运行时特性改为自包含模块，恢复逻辑按 site 查表分派

  每个可选特性（classes / iterators / methods）现在是一个 RuntimeFeature：
  opcode 处理器与可选的挂起恢复钩子同处一个目录，核心解释器只按表分派，
  不再认识具体特性的恢复语义。私有成员实现（private.ts / class.ts）迁入
  classes/，AsyncFromSyncIterator 迁入 iterators/，ASYNC_FROM_SYNC 处理器
  归位到 iterators 特性。旧的子路径导出保持兼容门面。

- 4fb5c3f: 修复私有成员的两个不可扩展边界

  - 新增 `init-priv-static` 指令：类定义时安装静态私有字段，显式把类对象压栈。
    静态字段初始化器里 `Object.preventExtensions(类)` 之后再写私有字段，现在按
    PrivateFieldAdd 抛 TypeError（此前运行帧拿不到类对象，检查被跳过）。
  - 私有方法 / 访问器的品牌安装（`addBrand`）在对象不可扩展时抛 TypeError，
    覆盖实例与静态两侧（结果按品牌对象缓存，避免每次构造枚举键）。
  - 派生类构造器返回外部对象（return override）时，实例可能不在声明类原型链上。
    读取私有方法 / 访问器改为回退到帧品牌定位声明位置，仍要求接收者持有该品牌。

- 1c868f7: 精简解释器实现，受保护产物的内嵌运行时更小（未压缩文本约 −10 KB）

  - 执行循环合并为单一实现：`run` / `runSync` 曾各自维护一份逐字重复的 Opcode
    分发代码，靠脚本改写源码维持同步；现在挂起语义只表达一次，同步入口复用同一
    份循环体，两份实现漂移的可能性消失
  - `yield*` 的跨挂起状态机独立成模块，解释器只保留分发与帧管理
  - 删除 21 个运行时不执行的 Opcode 处理器（被主循环遮蔽的死代码），并新增守护
    检查防止再次出现
  - 生成产物更小：内嵌运行时未压缩文本由 142,030 B 降至 131,800 B，minified 约
    −1.7 KB；gzip 后基本持平
  - 执行行为与性能不变：Test262 通过数 16,798 未变，差分用例逐例一致

- 6520679: 全局代码顶层的 `let` / `const` / `class` 按规范登记到 realm 的全局词法环境：

  - 不作为全局对象属性，同一 realm 的后续脚本 / 间接 eval 能读到已有绑定；
  - 跨脚本重复声明、或与 `var` / 不可配置全局属性冲突时抛 `SyntaxError`；
  - 初始化前读取（含 `typeof`）按 TDZ 抛 `ReferenceError`。

- 8f39f00: refactor(core): using / await using 拆为独立 resources 特性

  USING(70)、DISPOSE(71)、CHECK_DISPOSE_ERROR(102) 三个处理器与异步释放的
  恢复钩子迁入 features/resources/，核心解释器不再内联 DISPOSE 分支。
  yield* 与 using 属于语言控制流，由 createCoreRuntime 默认注入；折叠释放
  异常的逻辑收敛到 helpers.ts 单一实现。

- 7182738: test(core): 固化运行时模块边界契约

  新增架构测试：核心解释器不得 import 特性实现细节；每个可选特性的 handler
  键与编译侧 opcode 契约必须一致；yield* / using 作为控制流特性由核心运行时
  默认提供。顺带补齐 CHECK_CONSTRUCTOR 与 SUPER_CHECK_THIS 两个 opcode 在
  特性契约中的遗漏（此前检测会漏判这两条语法）。

- 0a08bde: 私有成员运行时收敛到独立模块 `private.ts`，私有名身份改为按类求值区分

  - 新增 `runtime/vm/private.ts`：私有名作用域（ClassScope）、私有字段槽、品牌
    校验的判定逻辑集中到一处；`features/class.ts` 的 5 个处理器只剩栈操作
  - 私有名字符串身份从「源码位置（privId）」改为「哪一次类求值声明」：品牌对象
    （实例侧原型 / 静态侧类句柄）映射到 ClassScope，字段槽记录安装它的 ClassScope，
    读写时要求它在访问点的作用域链上，ClassScope.parent 即词法外层类
  - 修复同一类体求值两次（工厂返回 class 等）时实例互相“认亲”的问题：
    `c1.f.call(c2)`、`#x in c2` 现在按规范抛 TypeError / 返回 false
  - Test262：`privatefieldget-typeerror-4`、`privatefieldset-typeerror-4` 转为通过，
    pass 17069 → 17071，mismatch 8 → 6，无新增失败
  - 顺带去掉 `GET_PRIV` / `SET_PRIV` 里访问器记录的读写分支（私有访问器早已改走
    mangled 属性键，这两支不可达）
  - 异常处理器索引改用下标遍历：该表在用户代码执行中首次构建，用户删掉
    `Array.prototype[Symbol.iterator]` 时 `for...of` 会用宿主错误替换用户异常
  - `runtime/core` 不含类特性，`private.ts` 被摇树剔除（min 56,422 B）

- b07ad06: 修复 `super[计算键] = 值` 的属性键转换时机

  `super[expr] = value` 此前在求值右值之前就把键转成 property key，且基对象为
  `null` 的检查也提前到了右值之前。现在按规范顺序执行：先求值键表达式，再求值
  右值，最后由 PutValue 做 base 空值检查与 ToPropertyKey。复合赋值路径不变，
  键仍复用已转换的结果。

## 0.1.1

### Patch Changes

- 1ec17b7: 修复 Test262 暴露的语义缺口并加固构建插件

  - `core`：修复异步生成器 `yield*` 代理、`super` 属性访问与调用，以及 `for` 循环 `let` 每轮绑定与异步任务调度顺序，恢复后不再错用上一轮的绑定槽位。
  - `plugin`：默认只虚拟化 `@virtualize` 标注的函数，未标注的模块原样透传，不再因箭头函数等不可编译构造中断构建。
  - `plugin`：匹配模块前剥离查询串，`?raw` / `?url` / `?worker` 等资源查询直接跳过；运行时目录在 `node_modules/byteveil` 与 `@byteveil/*` 下也能识别，避免把运行时自身再虚拟化一次。
  - `plugin`：注入运行时 import 时保留 `#!` 首行，重复转换幂等；只接受 `module` 输出格式；诊断转为打包器警告，编译失败的错误信息带上模块路径。
  - `plugin`：loader 改为在其他 loader 之后执行并声明 `cacheable`，JSX / TS 源文件可先用前置 loader 转成 ESM 再虚拟化。
  - `plugin`：配置类型收窄为 `Omit<ObfuscateOptions, …>`，`emitRuntimeImport`、`inlineRuntime`、`runtimeSource`、`bytecode`、`functionId`、`globalCode` 传入即类型错误，不再静默失效。

## 0.1.0

### Minor Changes

- 2bcdebb: 首个公开版本 0.1.0。发布编译器流水线、基于栈的 VM 运行时、CLI 与构建插件，支持选择性字节码虚拟化，内嵌运行时可在无 byteveil 环境下独立运行。
