# 名词解释

本页面解释 Byteveil 文档中常用的专业术语，尽量用普通开发者能看懂的语言表达。如果你是第一次接触字节码虚拟化，建议先从这里开始。

有具体使用或排障问题，请参阅 [常见问题（FAQ）](./faq.md)。

## 什么是 Byteveil？

简单来说，Byteveil 是一个 **JavaScript 字节码虚拟化工具**。它把你写的 JavaScript 函数翻译成一套“字节码”，然后生成一个小型虚拟机来运行这些字节码。

最终生成的文件还是一个普通的 `.js` 文件，可以在浏览器或 Node.js 中运行，但里面的逻辑不再是原始的 JavaScript 代码，而是一串字节码指令，普通的静态分析工具很难直接读懂。

> **注意**：Byteveil 不是加密工具，不能保证代码绝对安全。它的目标是**提高静态分析成本**，让攻击者需要花更多时间才能理解你的逻辑。

## 常用术语

### 虚拟化 (Virtualization)

把一段 JavaScript 代码“翻译”成另一种形式（字节码），再由一个小型虚拟机来执行，而不是直接让 JavaScript 引擎执行原始代码。

打个比方：原始代码就像是用中文写的指令，虚拟化后就像是把这些指令翻译成了一套只有特定机器能看懂的“密码表”，然后由这台“机器”（虚拟机）来执行。

### 字节码 (Bytecode)

字节码是编译后的中间形式，不是机器码（机器码是 CPU 直接执行的），也不是原始 JavaScript 源码。它是一种紧凑的二进制或数字序列，表示“压入一个数”、“相加”、“跳转”等底层操作。

在 Byteveil 中，字节码被封装在产物文件里，由运行时（Runtime）读取并执行。

### 栈式虚拟机 (Stack VM)

一种简单的虚拟机架构，它像一个“堆栈”一样工作：把数据压入栈顶，然后从栈顶弹出数据进行计算，再把结果压回栈顶。

例如计算 `1 + 2`：

1. 把 `1` 压入栈
2. 把 `2` 压入栈
3. 执行“加法”：弹出栈顶的两个数，相加，把结果 `3` 压回栈顶

Byteveil 的 VM 就是栈式的，所有操作都通过栈来传递数据。

### IR (中间表示，Intermediate Representation)

源码 → IR → 字节码 的中间步骤。IR 是一种抽象的、与具体机器无关的表示形式，方便编译器进行优化和检查。

在 Byteveil 中，源码先被转换成 IR，经过优化后再生成字节码。IR 让编译器可以在不同阶段独立地检查和优化代码，而不必直接操作复杂的字节码。

### 基本块与控制流图 (Basic Block / CFG)

IR 把函数拆成若干**基本块**：一段顺序执行、中途不会跳进跳出的指令序列，末尾以跳转、分支、返回或抛错等终结指令结束。基本块之间连成控制流图（CFG）；除了正常控制流边，图里还有异常处理器与 `finally` 清理边，供数据流分析和优化遍历。

### 作用域分析 (Scope Analysis)

分析代码中变量的定义位置和可见范围。例如，知道某个 `let x` 是在哪个花括号 `{}` 里定义的，哪些代码可以访问这个 `x`。

Byteveil 需要准确知道变量的作用域，才能正确地把代码编译成字节码，避免变量名混淆。

### 绑定分析 (Binding Analysis)

分析变量名和实际存储位置（绑定）的对应关系。例如，知道 `x` 指向哪个内存位置或栈位置。

这对于虚拟化很重要，因为字节码中不再使用变量名，而是使用槽位索引（比如“槽位 3”）。

### 资格分析 (Eligibility Analysis)

判断一个函数是否可以被安全地虚拟化。不是所有 JavaScript 代码都能被 Byteveil 处理，例如：

- `eval()`、`new Function()`：动态代码，无法提前编译
- `with` 语句：改变作用域，难以静态分析

资格分析会拒绝无法证明安全的语法，或者回退到原生执行。

### 运行期守卫 (Runtime Guard)

对动态代码的两道防线之一：编译期先拒绝静态可见的 `eval` / `Function` 引用；若入口是运行期才动态取得的（例如 `globalThis["ev" + "al"]`），VM 会在调用时按内建函数身份拦截并抛出 `EvalError`。守卫只覆盖按身份可识别的常见反射路径，不能保证拦住所有绕过形式。

### 标注指令 (Annotation Directives)

写在注释里的编译指令，用来指定哪些代码需要虚拟化：

- `/* @virtualize */`：只虚拟化紧邻的函数
- `/* @virtualize-file */`：虚拟化整个文件
- `/* @native */`：让该函数保持原生代码，不做虚拟化

### 选择 (Selection)

决定哪些函数进入虚拟化的方式。`selection: "auto"`（默认）在源码有标注时只选标注函数，没有标注时选全部函数；`"annotated"` 只选标注函数。构建插件不使用这个选项，范围由 `include` 与标注共同决定。

### 回退 (Fallback)

某个目标函数编译失败时的处理方式。`fallback: "error"`（默认）直接抛错；`"native"` 跳过该函数，保留原始 JavaScript 实现，并产生诊断信息。

### 模块体虚拟化 (Module Body)

`moduleBody: true` 时保留 `import` / `export` 语句，把模块其余顶层语句整体当作一个目标编译。适合保护整个模块的顶层逻辑。

### 宿主绑定 (Host Bindings)

虚拟化函数引用的模块顶层绑定（变量、函数等）。默认 `hostBindings: "bridge"` 会在模块作用域生成 getter / setter 桥接，让字节码读写这些绑定；`"off"` 关闭桥接，`"error"` 遇到这类引用直接报错。引用外层函数的局部变量无法桥接。

### 聚合编译 (Aggregate)

`aggregate: "module"` 把同一文件里的多个目标函数编译进同一个字节码容器，共用常量池和一份运行时实例；默认 `"function"` 让每个函数单独编译。

### 指令融合 (Instruction Fusion)

把多条简单的字节码指令合并成一条复杂的指令，以减少字节码体积和执行开销。

例如，把“加载常量 1”、“加载常量 2”、“相加”三条指令，融合成一条“加载常量 3”的指令。

### 窥孔优化 (Peephole Optimization)

在相邻指令的小窗口内做等价替换的本地优化，例如把 `load-local a; store-local b` 合并成拷贝指令，或把 `push-const k; return` 合并成 `RETURN_CONST`。与“指令融合”的区别：指令融合泛指多条简单指令合成一条复杂指令，窥孔优化特指这种局部窗口匹配；IR 层和字节码发射阶段都会执行。

### 常量折叠 (Constant Folding)

编译期直接算出常量运算的结果，用一条 `push-const` 代替多条指令。例如 `push-const 1; push-const 2; add` 折叠为 `push-const 3`。只在能精确复现 JavaScript 语义时折叠，涉及对象身份、可能抛错或触发用户代码的运算一律跳过。

### 常量传播 (Constant Propagation)

跨基本块的前向数据流分析：跟踪某个槽位在所有到达路径上是否恒为同一个字面量，为常量折叠和死存储删除提供依据。被闭包捕获的绑定、非严格映射 `arguments` 的形参、带身份的对象常量，以及异常处理器入口都不会被当成常量。

### 死存储删除 (Dead Store Elimination)

删除写入后再也没有被读取的槽位赋值（把 `store-local` 降级为不改槽位的 `pop`），通常与常量传播配合，清理折叠后剩下的冗余写入。

### 标量替换 (Scalar Replacement)

编译期证明某个局部对象 / 数组字面量不会逃逸（未被闭包捕获、只在固定的常量属性或下标上读写）后，省去对象分配，把各字段值直接放进独立临时槽，读取改成读对应槽位。数组展开 `[...[...]]` 等场景还会保留运行期守卫，以防内建迭代器被改写。

### 函数内联 (Function Inlining)

把被调用的小函数体直接展开到调用点，省去调用开销，并让常量传播等优化能够跨函数边界继续生效。除普通小函数外，还支持一层自递归展开与常量实参特化。

### 循环不变量外提 (LICM, Loop-Invariant Code Motion)

把循环体内结果不随迭代变化的纯表达式移到循环前置块，避免每轮重复计算。只对能证明语义（包括异常抛出时机）不变的形状做外提，必要时使用版本化守卫。

### 循环计划 (Loop Plan / `LOOP_PLAN`)

针对简单计数循环（`for`、`do...while`、数组 `for...of` 快路径等）的整段融合：编译期把循环头条件与循环步编成常量池里的一条计划字符串，运行时一次 opcode 分发后就在紧凑的 JS `while` 循环里跑完整段迭代，省去每轮的分发与操作数解码。其中直线型循环体还会被编成由 mini 指令组成的**程序计划**。计划只保存物理槽位号与内联常量，不引用常量池下标，因此常量池扰动不会破坏它；执行仍由普通 JS 代码完成，不依赖 `eval` / `new Function`。

### 常量池 (Constant Pool)

字节码用到的常量（字符串、数字、函数名等）集中存放在一张表里，指令通过下标访问它们。常量单独存放可以减小指令体积，也方便统一重排或压缩。

### 常量池扰动 (Constant Pool Shuffle)

把字节码中使用的常量（如字符串、数字）重新排序，打乱原有的顺序，增加逆向分析的难度。默认开启，按 `seed` 生成可复现的置换；可通过 `obfuscation.constantPoolShuffle: false` 关闭。

### 逻辑 Opcode / 物理 Opcode (Logical / Physical Opcode)

逻辑 Opcode 是编译器输出的、带可读名称的指令编号，用于反汇编、校验和调试；物理 Opcode 是写入产物时按 `seed` 映射后的实际编号。同一份字节码可以映射成不同的物理编号。

### Opcode 随机化 (Opcode Randomization)

把指令编码（Opcode）按一定的种子重新映射，使得不同构建产出的字节码指令集不同，增加攻击者识别指令含义的难度。

### 运行时 (Runtime)

负责解释执行字节码的代码，包含栈式 VM 和各种特性处理器。

默认 `module` 产物通过 `import { createRuntime } from "byteveil/runtime"` 引用运行时，交给打包器解析；也可以显式传入运行时源码（`runtime: { mode: "inline", source }`）把运行时内嵌进产物，使产物自包含、无需额外依赖。

### 内嵌运行时 (Inline Runtime)

通过 `runtime: { mode: "inline", source }` 把打包好的运行时源码直接写进产物。产物不再 `import` 外部运行时，可以独立运行；`source` 需要调用方自己提供，`obfuscate()` 不会代为打包。

### 运行时特性 (Runtime Feature)

运行时中处理特定语法能力的模块，例如类支持（class）、迭代器支持（iterators）、方法调用支持（methods）。

当前默认运行时是完整单一入口，这些能力全部装配在一起，不再按产物拆出精简版本。`obfuscate()` 返回的 `usedOpcodes` 可用于生成裁剪原型。

### 特性处理器 (Feature Handler)

运行时中负责处理特定语法特性的代码模块。例如，迭代器特性处理器负责处理 `for...of` 循环，私有成员特性处理器负责处理 `#x` 私有字段。

### 产物 (Output/Product)

编译完成后生成的最终文件，通常是一个 `.js` 文件。它包含：

- 虚拟化后的字节码
- 源码补丁（把原函数替换为调用 VM 调用的代码）
- 运行时入口的 `import`；显式内嵌运行时（`inline`）时则包含运行时代码

### 压缩 (Compression, LZSS)

`compression: true` 时对字节码容器载荷使用 LZSS 压缩。只有压缩后确实变小时才采用，否则保留原始载荷。

### 源码补丁 (Source Patch)

在原始源码中，把被虚拟化的函数体替换成调用 VM 运行时的代码。例如：

```js
// 原始代码
function add(a, b) {
  return a + b;
}

// 虚拟化后
function add(a, b) {
  return __byteveil.call(0, [a, b], this);
}
```

### IIFE / ESM 输出

产物的两种打包格式：

- **IIFE (Immediately Invoked Function Expression)**：立即执行函数，适合直接在 `<script>` 标签中使用
- **ESM (ES Module)**：ES 模块格式，适合在现代构建工具（Vite、Webpack、Rollup）中使用

### 命名函数表达式 (NFE, Named Function Expression)

带有名称的函数表达式。例如：

```js
const f = function foo() {
  return foo; // 函数体内部可以通过 foo 引用自身
};
```

NFE 的名称绑定仅在函数自身作用域内可见，外部无法通过名称访问。严格模式下对名称赋值会抛出 `TypeError`，非严格模式下静默忽略。

Byteveil 在编译期会为 NFE 的名称创建一个单独的绑定槽位，并在函数入口时用 `INIT_FUNCTION_NAME` 指令将当前函数句柄写入该槽位，实现与原生 JavaScript 一致的名称引用语义。

### 反汇编 (Disassembly)

把字节码还原成可读的指令列表，显示逻辑 Opcode、常量池、函数表和跳转目标。CLI 的 `inspect` 命令和 API 的 `disassemble()` 都基于反汇编器，用于开发期核对指令序列和差分测试。

### 差分测试 (Differential Testing)

一种测试方法：把同一段代码分别用“原生 JavaScript 引擎”和“Byteveil VM”执行，比较返回值、异常和副作用是否一致。如果不一致，说明虚拟化有语义错误。

Byteveil 依赖大量差分测试来确保语义正确性。

### 模糊测试 (Fuzz Testing)

随机生成受支持子集内的程序，比较原生执行与 VM 执行的结果。Byteveil 用它批量发现语义差异，发现不一致时会保存可复现的用例。

### 槽位 (Slot)

字节码中用于存储局部变量、参数的编号位置。编译器在编译期把每个绑定（如 `let x`、函数参数）分配一个固定的槽位索引，运行时通过 `load-local` / `store-local` 指令读写该槽位。字节码中不再使用变量名，而是直接用数字索引访问。

### 暂时性死区 (TDZ, Temporal Dead Zone)

`let`、`const`、`class` 声明在初始化前不能访问的区域。例如：

```js
console.log(x); // 报错：x 处于 TDZ
let x = 1;
```

Byteveil 通过给绑定打上 `tdz` 标记，在运行时读取未初始化的槽位时抛出 `ReferenceError`，与原生 JavaScript 语义保持一致。

### 保护标记 (Protection Flags / Guards)

VM 在运行时检查绑定是否仍处于 TDZ、是否为 `const` 的标记（对应 `MARK_TEMPORAL_DEAD_ZONE` / `MARK_CONSTANT_BINDING` 指令），保证读写时机与原生语义一致。若编译期能证明处理器路径不会碰到未初始化或只读绑定，就可以省略这些标记以减少开销。

### 品牌 (Brand, Private Brand)

用于私有字段（`#x`）访问控制的内部标记。当类定义私有字段时，VM 会给实例打上该类的“品牌”标记；访问私有字段时，运行时检查目标对象是否携带对应的品牌。如果没有（例如在非实例对象上访问 `#x`），则抛出 `TypeError`，防止私有成员被泄露给不属于该类的对象。

### 环境记录 (Environment Record) / Cell

VM 中用于表示作用域环境的数据结构。每个函数调用会创建一个环境记录，里面包含一组 `Cell`（单元格），每个 Cell 存储一个变量的值和初始化状态。闭包捕获变量时，多个函数可以共享同一个环境记录，从而实现变量的共享和修改可见。

### 闭包 (Closure)

函数及其引用的外部变量环境的组合。当一个函数引用了外层作用域的变量，并且该外层函数已经返回后，这个函数仍然可以访问那些变量。Byteveil 通过 `make-closure` 指令创建闭包，并通过环境记录链（upvalue）在运行时解析被捕获的变量。

### VM 帧 (VM Frame)

VM 执行一个函数时创建的执行上下文。帧包含操作数栈、局部槽位、当前指令指针（ip）、`this` 值、环境记录等信息。函数调用时压入新帧，返回时弹出帧，嵌套调用形成帧栈。

### 异常表 (Exception Table)

字节码容器中的一张表，把函数内代码区间 `[start, end)` 映射到对应的异常处理器入口。处理器分为 `catch`（捕获普通异常）和 `finally`（还接收完成信号）两类；`try/catch/finally`、`using` 资源释放与迭代器关闭都在字节码层通过它表达。

### 完成信号 (Completion Signal)

VM 内部表示「不能被 JS `catch` 捕获的突然完成」的信号，典型来源是生成器 `.return()`。它沿异常表传播，跳过 `catch` 块，只触发 `finally` 与迭代器关闭等清理处理器，最后由驱动层转换成 `{ value, done: true }`。

### 迭代器关闭 (Iterator Close)

`for...of` 或解构提前退出（`break` / `return` / `throw`）时，规范要求对尚未耗尽的迭代器调用 `.return()` 释放资源。Byteveil 在 IR 与字节码层插入相应的清理处理器，而不是依赖宿主引擎的展开流程。

### Test262

JavaScript 语言标准的官方测试套件，由 ECMA 国际标准组织维护。Byteveil 使用 Test262 的子集来验证 VM 对各种语法特性的支持情况。

---

## 相关链接

- [快速开始](./getting-started.md) - 快速上手 Byteveil
- [常见问题（FAQ）](./faq.md) - 使用与排障问题
- [语法支持](./supported-syntax.md) - 查看哪些语法可以被虚拟化
- [架构设计](./architecture.md) - 深入了解编译器流水线和运行时架构
- [命令行（CLI）](./cli.md) - 命令行工具使用说明
- [编程式 API](./api.md) - 通过 Node.js API 调用 Byteveil
