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

### 品牌 (Brand, Private Brand)

用于私有字段（`#x`）访问控制的内部标记。当类定义私有字段时，VM 会给实例打上该类的“品牌”标记；访问私有字段时，运行时检查目标对象是否携带对应的品牌。如果没有（例如在非实例对象上访问 `#x`），则抛出 `TypeError`，防止私有成员被泄露给不属于该类的对象。

### 环境记录 (Environment Record) / Cell

VM 中用于表示作用域环境的数据结构。每个函数调用会创建一个环境记录，里面包含一组 `Cell`（单元格），每个 Cell 存储一个变量的值和初始化状态。闭包捕获变量时，多个函数可以共享同一个环境记录，从而实现变量的共享和修改可见。

### 闭包 (Closure)

函数及其引用的外部变量环境的组合。当一个函数引用了外层作用域的变量，并且该外层函数已经返回后，这个函数仍然可以访问那些变量。Byteveil 通过 `make-closure` 指令创建闭包，并通过环境记录链（upvalue）在运行时解析被捕获的变量。

### VM 帧 (VM Frame)

VM 执行一个函数时创建的执行上下文。帧包含操作数栈、局部槽位、当前指令指针（ip）、`this` 值、环境记录等信息。函数调用时压入新帧，返回时弹出帧，嵌套调用形成帧栈。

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
