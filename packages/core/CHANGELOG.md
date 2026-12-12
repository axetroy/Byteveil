# @byteveil/core

## 0.1.2

### Patch Changes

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
  - 对象字面量的方法 / 访问器标记为拥有 home 对象：方法体里的直接 eval 可以合法使用 `super.x`（基对象按接收者原型动态解析）
  - 含直接 eval 的对象字面量方法一律取动态 home：方法体本身没有 Super 节点时，内联的 eval 体仍需 home
  - 移除运行期按「被调值等于全局 eval」推断的直接 eval 严格性启发式：间接 eval 不继承调用方严格模式，直接 eval 的字面量体在编译期内联时已按调用方严格性解析
  - 新增 EVAL_ENTER 指令：内联 eval 每次执行分配独立作用域编号，闭包随创建时的编号继承，模板对象缓存按其隔离（同一次 eval 内共享、跨执行新建）
  - 对象 rest 改为真正的 CopyDataProperties：先 [[OwnPropertyKeys]] 再按顺序只对未被排除的键取 [[GetOwnProperty]]（被排除键不再触发 Proxy 的 gopd / Get，顺序也不再被排除集打乱）
  - sloppy 直接 eval 在全局引入的 var / 函数改为「执行到 eval 时才创建全局属性」且属性可配置：eval 之前的标识符引用仍抛 ReferenceError，后续脚本再声明同名 let/const 不算冲突
  - 这些名字的标识符读取优先回查宿主的全局词法绑定（词法绑定在解析时优先于全局对象属性，且只在宿主侧可见）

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
