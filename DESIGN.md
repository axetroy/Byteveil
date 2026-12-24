# Byteveil — JavaScript VM 虚拟化混淆引擎架构设计书

> 文档版本：v0.3  
> 状态：Architecture Draft  
> 项目名称：`Byteveil`  
> 项目定位：JavaScript Bytecode Virtualization & Obfuscation Engine  
> 核心路线：TypeScript 工具链 + Acorn Parser + 自研 Scope/IR/Bytecode + JavaScript Register VM  
> 关键决策：**不依赖 Babel 全家桶；MVP 不包含 Babel Parser、Babel Traverse 或 Babel Generator。**

---

## 0. 本版变更摘要

相较于 v0.2，本版正式采用 **Byteveil** 作为项目名称，并统一仓库、npm 包、CLI、API 与目录命名。

相较于 v0.1，本版调整了前端依赖和源码输出方式：

1. 使用 **Acorn** 解析标准 JavaScript，使用 **acorn-walk** 提供基础 AST 遍历能力。
2. 自研 AST Adapter、Visitor、Scope Analyzer、IR 和 Bytecode 后端，核心语义不绑定 Acorn 节点类型。
3. MVP 不使用 Babel Generator；保留原始源码，通过 AST 节点的 `start` / `end` 范围进行局部源码替换。
4. 明确区分“编译器依赖”和“生成文件运行时依赖”：Acorn 只在构建时运行，不会被打包进用户最终执行的 VM Runtime。
5. 收窄首版虚拟化范围：先支持可可靠建模的普通函数子集，再逐步加入闭包、复杂参数、异常和异步语义。
6. 补充 Parser 能解析语法不等于 VM 能正确执行该语法的原则，以及不支持语法的回退策略。

## 1. 项目概述

### 1.1 项目愿景

构建一个开源 JavaScript VM 虚拟化混淆工具。开发者可以选择特定函数或代码区域，将其编译成项目自定义的字节码，并在输出 JavaScript 文件中嵌入专用 VM Runtime。浏览器或 Node.js 执行输出文件时，由这个 JavaScript Runtime 解释执行字节码。

项目的核心不是“把源码编码成一段字符串”，而是提供完整且可测试的编译链路：

```text
JavaScript Source
      │
      ▼
  Acorn Parser
      │
      ▼
 AST Adapter / Normalizer
      │
      ▼
 Scope & Semantic Analysis
      │
      ▼
 Virtualization Eligibility Check
      │
      ▼
 AST → Project IR
      │
      ▼
 IR → Logical Bytecode
      │
      ▼
 Optimization / Obfuscation Passes
      │
      ▼
 Bytecode Serialization
      │
      ├────────────────────┐
      ▼                    ▼
 Source Patcher       VM Runtime Generator
      │                    │
      └──────────┬─────────┘
                 ▼
       Self-contained JS Output
```

### 1.2 项目定位

项目定位为 **JavaScript Virtualization Engine / VM-based Obfuscator**，而不是通用压缩器、加密工具或 JavaScript 编译器的完整替代品。

预期应用场景：

- 提高商业 SDK 中部分算法和业务逻辑的静态分析成本。
- 保护浏览器插件或前端应用中的选定逻辑。
- 提高 Node.js 分发代码中指定函数的阅读与自动化分析成本。
- 作为 JavaScript 语义、字节码、虚拟机和逆向分析的研究项目。

本项目不承诺：

- 无法逆向、无法调试或绝对安全。
- 可以在客户端安全保存密钥、口令或长期凭据。
- 任意 JavaScript 程序都能无损虚拟化。
- 虚拟化代码达到原生 V8、SpiderMonkey 或 JavaScriptCore 的执行性能。

客户端 VM 和字节码最终都需要在攻击者可控制的环境中运行。运行时 Hook、断点、内存检查和指令跟踪仍然可能恢复程序行为。因此本项目的安全目标是提高分析成本，而不是提供密码学意义上的机密性。

### 1.3 关键设计原则

1. **语义正确优先于混淆强度。** 无法证明或测试语义保持的语法，应拒绝虚拟化或回退原生代码。
2. **选择性虚拟化优先于全量虚拟化。** 普通 UI、框架胶水代码和性能敏感路径不必进入 VM。
3. **前端可替换。** Acorn 只负责提供输入 AST；内部 IR 不依赖 Acorn 节点类型。
4. **Runtime 边界清晰。** 运行时是单一完整入口，全部语法特性一起装配；可按部署方式选择 import、inline 或自定义运行时模块，并用 `supportedOpcodes` 白名单校验产物。
5. **可调试、可反汇编、可差分测试。** 开发模式提供反汇编与模块转储，发布产物只携带编码后的字节码、seed 掩码与压缩载荷。
6. **依赖最少但不盲目自研。** 使用成熟 Parser；只对本项目真正需要控制的语义分析、IR、指令集、Runtime 和源码补丁系统自研。
7. **输出自包含。** 默认产出一个可直接加载的 `.js` 文件，不要求用户额外部署 VM 文件或服务。

## 2. 技术选型与依赖策略

### 2.1 推荐依赖

| 层级 | 方案 | 用途 | 是否进入最终输出 |
|---|---|---|---|
| 开发语言 | TypeScript | 编译器、CLI、Runtime 源码 | Runtime 构建后会进入输出；TS 类型本身不会 |
| Parser | `acorn` | 解析标准 JavaScript，生成 ESTree 风格 AST | 否 |
| AST 遍历 | `acorn-walk` | 提供基础遍历工具 | 否 |
| AST 适配 | 自研 | 将 Parser AST 转成项目内部节点/接口 | 否 |
| Scope Analyzer | 自研 | Binding、作用域、捕获变量和语义限制分析 | 否 |
| IR / Bytecode | 自研 | 中间表示、指令编译和序列化 | 否 |
| Runtime | 自研 TypeScript | 在 JS 宿主中解释执行字节码 | 是，可选 import / inline / 自定义模块 |
| 源码补丁 | 自研范围替换器 | 只替换目标函数并注入 Runtime | 否 |
| 测试 | Vitest 或 Node.js test runner | 单测、差分测试、回归测试 | 否 |

建议首版安装：

```bash
npm install acorn acorn-walk
npm install -D typescript vitest
```

`acorn` 和 `acorn-walk` 是构建工具依赖，不是输出文件的运行时依赖。最终产物通常只包含生成的 VM Runtime、字节码数据和必要的包装代码。

### 2.2 为什么首版不使用 Babel 全家桶

对于本项目的 MVP，Babel 的完整 AST 转换生态并不是必需条件：

- 不需要 Babel Preset 来做语法转译。
- 不需要 Babel Traverse 来承担全部语义分析。
- 不需要 Babel Generator 重新生成整份源码。
- 不需要 Babel Plugin API 来扩展编译流水线。

Acorn 可以解析标准 ECMAScript 并输出 ESTree 风格 AST；`acorn-walk` 可以提供基础节点遍历。项目仍需自行完成作用域和语义分析，这部分工作不会因为换成 Babel 而消失。

需要避免一个误解：**Babel Parser 是独立包，不等于 Babel 全家桶。** 如果未来确实需要 TypeScript、JSX、Flow 或实验性语法，可以将 `@babel/parser` 作为可选 Parser Adapter，而不是让核心编译器依赖 Babel 的节点体系和转换生态。

### 2.3 Acorn 的边界

Acorn 适合作为首版 Parser，但它有明确边界：

- 支持标准化的 ECMAScript 语法；`ecmaVersion: "latest"` 表示使用当前安装版本所支持的最新语法，不意味着支持未来所有提案。
- 不原生解析 TypeScript 类型语法。
- 不原生解析 JSX。
- 对尚未成为标准的语法提案，需要额外插件或其他 Parser。

推荐处理方式：

1. **MVP 只接受标准 JavaScript。** TypeScript 项目先由用户已有构建流程擦除类型并输出 JS，再交给本工具。
2. JSX 项目先由用户的 JSX 转换流程输出 JS。
3. 在 Parser Adapter 中隔离 Acorn；未来可以增加 Babel Parser、Meriyah 或其他 Parser Adapter。
4. 不要为了支持 TS/JSX 而在核心 IR 中混入类型节点或 JSX 节点。

如果项目定位以后扩展为“直接虚拟化 TS/JSX 源文件”，再评估可选 Parser；不应让 MVP 为尚未确定的输入形态背负复杂依赖。

### 2.4 依赖体积的正确衡量方式

不要只比较 npm 包的压缩体积。对本项目至少应分别统计：

- CLI 安装依赖体积（Parser、遍历器和编译工具）。
- 发布包体积（用户安装的工具本身）。
- 最终生成文件体积（VM Runtime + 字节码 + 包装层）。
- 每个被虚拟化函数引入的 Runtime 增量。

Acorn 不会自动进入用户最终执行的 VM 文件。真正影响浏览器产物大小的，是 VM Runtime 的实现、运行时接入方式、字节码编码和封装方式。

### 2.5 核心原则：Parser 能解析 ≠ VM 能正确执行

例如 Acorn 能解析 `async function`，并不表示本 VM 已实现 `await` 的挂起/恢复、Promise 微任务时序和异常传播语义。语法支持状态和 VM 语义支持状态必须分别维护。

## 3. 范围与版本策略

### 3.1 端到端目标

核心闭环已经实现，后续能力扩展仍以同一链路为准：

```text
输入 JS
  → 选择满足约束的函数
  → 解析和语义检查
  → 编译成字节码
  → 生成 JS VM Runtime
  → 用 Runtime 执行
  → 与原生 JS 执行结果做差分验证
```

当前支持的语法和运行时能力以
[docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md) 为准。

### 3.2 明确不保证的能力

- 密码学意义上的机密性，或对运行时 Hook、断点、内存检查的绝对防护。
- 任意 JavaScript 程序的无损虚拟化；未列入支持矩阵的语法默认不支持。
- `with`、`eval` / `Function` 构造器等动态代码语义（一律拒绝虚拟化）。
- 任意 `Proxy` / `Reflect` 组合的透明兼容保证。
- 对依赖 `Function.prototype.toString()`、精确栈轨迹或引擎内部细节的代码作透明兼容承诺。
- 与原生 V8、SpiderMonkey 或 JavaScriptCore 相当的执行性能。

### 3.3 兼容性状态

每个 AST 结构和运行时能力都应标记以下状态之一：

| 状态 | 含义 | 默认行为 |
|---|---|---|
| Supported | 有单测、差分测试和回归测试保障 | 允许虚拟化 |
| Experimental | 已实现，但语义覆盖不足 | 显式开启并输出警告 |
| Unsupported | 未实现或无法可靠保持语义 | 保留原生代码或报错 |

默认策略是 `fallback: "error"`：无法虚拟化的候选让构建直接失败，避免静默跳过用户明确要求保护的函数；希望尽量产出可用产物时显式设置 `fallback: "native"`，并按 `BYV101` 诊断核对哪些函数退回了原生。

## 4. 总体架构

### 4.1 模块边界

| 模块 | 职责 | 不应承担的职责 |
|---|---|---|
| CLI / Public API | 读取配置、输入和输出文件 | 实现 AST 节点编译 |
| Parser Adapter | 解析源码并提供统一入口 | 决定 VM 指令 |
| AST Normalizer | 规范化可支持的语法形态 | 自行猜测不支持语义 |
| AST Visitor | 收集节点、注释和函数候选 | 生成最终字节码 |
| Scope Analyzer | 作用域、Binding、引用和捕获分析 | 字节码序列化 |
| Eligibility Analyzer | 判定函数是否可虚拟化 | 静默忽略语义限制 |
| IR Builder | AST → 项目内部 IR | 直接依赖 Acorn 节点类型 |
| IR Optimizer | IR 层局部优化 | 未经证明地改变可观察行为 |
| Bytecode Lowering | IR → 寄存器 Opcode | 最终机制混淆或运行时实现 |
| Bytecode Transform | 常量池置换、字符串掩码、容器校验 | 声称提供绝对机密性 |
| Codec | 常量池、函数表、异常表与代码段编解码 | 执行字节码 |
| Runtime Bundler | 打包与校验 JS VM Runtime | 解析用户源码 |
| VM Runtime | 指令解释、帧管理、宿主互操作 | 访问构建期文件系统 |
| Source Patcher | 基于源码范围替换目标节点 | 全文件 AST 重新打印 |
| Output Generator | 拼接 Runtime、字节码和源码 | 作用域分析 |
| Test Harness | 差分、回归、性能测试 | 生产运行时依赖 |

### 4.2 编译流水线

#### A. 解析

使用 Acorn 解析完整文件，设置明确的 `sourceType`、`ecmaVersion` 和 `locations/ranges`。需要注释时通过 Acorn 的注释回调收集注释及其源码范围。

Parser 的输出首先经过 `ParserAdapter`，核心模块不允许到处直接引用 Acorn 类型。

#### B. AST 规范化

只做不改变语义且有测试的规范化。例如统一函数节点入口、生成项目内部节点标识、建立注释到函数节点的关联。不要在这一层进行激进的语法降级。

#### C. 函数发现与虚拟化选择

根据注释、配置和资格分析选出目标函数。每个候选函数必须生成诊断信息，说明可虚拟化、回退或失败的原因。

#### D. Scope 与语义分析

构造 Scope Graph 和 Binding 表。所有局部变量引用必须解析到 Binding ID，而不是仅凭变量名字符串判断身份。

#### E. AST → IR

将支持的 AST 节点转换为项目自己的 IR。IR 不应是 Acorn AST 的简单复制；它应表达编译器需要的语义信息，例如局部槽位、基本块、控制流边和异常区域。

#### F. IR → 寄存器字节码

`vm/lower.ts` 将栈式 IR 降级为寄存器指令并分配寄存器 / 槽位；`vm/codec.ts` 再序列化为 v18 容器，按需执行常量池置换、字符串掩码与 LZSS 压缩。

#### G. Runtime 接入

运行时是单一完整入口，产物通过 import、内联或自定义模块接入；`supportedOpcodes` 白名单用于校验产物实际使用的 Opcode 子集。

#### H. 源码局部替换

保留原始源码文本，只替换需要虚拟化的函数节点，并在合适位置注入 Runtime 和字节码容器。避免重新打印整份文件。

## 5. Parser Adapter 与 AST 设计

### 5.1 Parser 接口

```ts
export interface ParseOptions {
  sourceType: "script" | "module";
  ecmaVersion: "latest" | number;
  allowHashBang?: boolean;
  preserveComments?: boolean;
}

export interface ParsedProgram {
  ast: ProgramNode;
  comments: CommentNode[];
  sourceType: "script" | "module";
}

export interface ParserAdapter {
  parse(source: string, options: ParseOptions): ParsedProgram;
}
```

`ProgramNode` 和 `CommentNode` 应是项目定义的最小接口或经过适配的 ESTree 结构。Acorn 专属字段不得渗透到编译器其他层。

### 5.2 Acorn 配置示例

```ts
import { parse } from "acorn";
import * as walk from "acorn-walk";

const comments: Array<{
  type: string;
  value: string;
  start: number;
  end: number;
}> = [];

const ast = parse(source, {
  ecmaVersion: "latest",
  sourceType: "module",
  locations: true,
  onComment: comments,
});

walk.simple(ast, {
  FunctionDeclaration(node) {
    // 收集函数候选；后续交给自研资格分析器。
  },
});
```

此示例展示解析和遍历入口，不代表 `FunctionDeclaration` 已满足虚拟化资格。语义分析必须另行执行。

### 5.3 为什么使用 Parser Adapter

Parser Adapter 可以避免未来更换 Parser 时重写编译器。可能的未来适配器包括：

- `AcornParserAdapter`：首选，面向标准 JavaScript。
- `BabelParserAdapter`：可选，未来需要 TypeScript / JSX 输入时启用。
- 其他 ESTree 兼容 Parser：在经过兼容性测试后接入。

### 5.4 AST 遍历策略

`acorn-walk` 可用于常规节点访问，但 Scope Analyzer 需要掌握遍历上下文，因此建议自建带 Context 的 Visitor：

```ts
interface VisitContext {
  currentScopeId: ScopeId;
  currentFunctionId?: FunctionId;
  parent?: Node;
  phase: "discover" | "scope" | "lower";
}
```

可采用三类遍历：

1. **发现遍历**：找函数、注释、指令和候选节点。
2. **作用域遍历**：构建 Scope、Binding 和引用关系。
3. **降级遍历**：在已完成语义解析的前提下生成 IR。

不要在单次 Visitor 中同时做变量解析、控制流生成和字节码发射；这会使遍历顺序与语义边界耦合。

## 6. 虚拟化选择与源码改写

### 6.1 选择模式

```ts
export type VirtualizationMode =
  | "annotation"
  | "include"
  | "selective";
```

- `annotation`：通过注释显式指定目标。
- `include`：通过配置指定文件、函数或路径规则。
- `selective`：结合显式标记、规则和资格分析选择候选。

注释示例：

```js
/* @virtualize */
function calculateLicense(input) {
  return input.plan * 100 + input.expireDays;
}

/* @native */
function renderPage() {
  document.querySelector("#app");
}
```

注释只是选择提示，不代表函数一定能被虚拟化。若函数使用了不支持的语义，仍然需要回退或报错。

### 6.2 局部源码替换，不使用全文件 Generator

首版不需要 AST Generator。解析器会提供节点源码范围，Source Patcher 可以对原始字符串执行局部替换：

```ts
interface SourceEdit {
  start: number;
  end: number;
  replacement: string;
}

function applyEdits(source: string, edits: SourceEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let output = source;

  for (const edit of sorted) {
    if (edit.start < 0 || edit.end < edit.start || edit.end > output.length) {
      throw new Error("Invalid source edit range");
    }
    output =
      output.slice(0, edit.start) +
      edit.replacement +
      output.slice(edit.end);
  }

  return output;
}
```

生产实现还必须检查：

- 编辑范围不能非法重叠。
- 同一函数不能被重复替换。
- 嵌套目标函数需要定义明确的处理策略；MVP 可以拒绝嵌套目标或只允许最内层/最外层之一。
- 插入 Runtime 的位置必须符合 Script / Module 语义。
- 生成包装代码的标识符必须避免与用户变量冲突，可采用作用域安全的随机名称或 IIFE 闭包。
- 需要 source map 时再评估 `magic-string` 等专用工具；MVP 可以先输出准确的构建诊断，不承诺完整 source map。

### 6.3 函数包装策略

将目标函数替换为 VM 调用包装器时，必须保留可观察到的函数形态和调用约定。不同函数形态不能使用同一段模板机械替换。

首版建议仅支持顶层普通函数声明 / 函数表达式，并限制参数形态。以下特性需要单独建模和测试：

- `this` 绑定与严格模式。
- `arguments` 对象及其别名行为。
- `new` 调用和 `new.target`。
- 函数名、长度、原型和构造能力。
- 默认参数、rest、解构参数。
- 闭包捕获及函数逃逸。
- 函数 `toString()` 和栈轨迹差异。

任何没有通过兼容测试的形态都必须被资格分析器拒绝。

## 7. Scope 与语义分析

### 7.1 Scope Graph

建议最少包含以下作用域类型：

```ts
type ScopeKind =
  | "program"
  | "function"
  | "block"
  | "catch"
  | "class";

interface Scope {
  id: ScopeId;
  kind: ScopeKind;
  parentId?: ScopeId;
  bindings: Map<string, BindingId>;
  children: ScopeId[];
}
```

### 7.2 Binding 表

```ts
interface Binding {
  id: BindingId;
  name: string;
  kind: "var" | "let" | "const" | "parameter" | "function" | "class";
  scopeId: ScopeId;
  slot?: number;
  captured: boolean;
  initializedAtEntry: boolean;
  reads: number;
  writes: number;
}
```

标识符引用必须解析到 Binding ID。仅凭名称匹配无法正确处理同名变量遮蔽、嵌套作用域和闭包。

### 7.3 必须分析的语义

- `var` 的函数级提升。
- `let` / `const` 的块级作用域和 TDZ。
- 参数绑定和函数声明绑定。
- 嵌套函数捕获变量。
- 读写引用和未解析标识符。
- `this`、`arguments`、`new.target` 等特殊引用。
- `return`、`throw` 和控制流可达性。
- `eval` / `Function` 构造器、`with` 等动态作用域风险。

### 7.4 闭包实现建议

闭包阶段不要只把捕获变量复制进普通对象。被捕获变量可能被多个闭包共享并修改，需要使用共享 Cell / Environment Record：

```ts
interface Cell {
  value: unknown;
  initialized: boolean;
}

interface Env {
  parent?: Env;
  cells: Cell[];
}
```

这只是实现方向；真正落地时还需定义 `const` 写保护、TDZ 错误、函数声明提升、环境链查找和 VM 函数作为宿主函数值的互操作约定。

### 7.5 分层实现

作用域分析按 AST 类别切分在 `analysis/scope/` 下，`scope.ts` 只保留入口与对外类型视图：

| 文件 | 职责 |
| --- | --- |
| `types.ts` | 作用域图、绑定视图、类信息、`AnalyzedFunction` |
| `helpers.ts` | 合成节点、函数名归一 |
| `base.ts` | 作用域图与绑定声明、名字解析（`ScopeBase`） |
| `patterns.ts` | 参数模式与解构目标的声明与求值顺序 |
| `classes.ts` | heritage、成员表、私有名、计算键、构造器合成 |
| `functions.ts` | 函数作用域建立、参数与 `arguments`、命名推断 |
| `expressions.ts` | 标识符引用解析、闭包捕获登记、赋值目标 |
| `statements.ts` | 块入口提升与预声明、声明语句、控制流与异常 |

各层用继承链串起来（`ScopeBase` → `PatternScope` → `ClassScope` → `FunctionScope`
→ `ExpressionScope` → `StatementScope` → `ScopeAnalyzer`）。遍历天然是双向的
（语句里有表达式，表达式里有函数体），所以「向上调用」的方法在 `base.ts` 末尾
声明成 `abstract`：实现层漏写或签名漂移都会在编译期报错，而不是运行期
`this.xxx is not a function`。`noImplicitOverride` 打开的 `override` 关键字让
「哪一层实现了哪个契约」在调用点就能看出来。

## 8. 中间表示（IR）

### 8.1 设计目标

IR 是 AST 与字节码之间的稳定边界。它应当：

- 不依赖 Acorn AST 类型。
- 表达已经解析的变量绑定和控制流。
- 便于验证、优化、反汇编和测试。
- 允许以后更换 Parser 或调整 Bytecode ISA。

### 8.2 推荐 IR 形态

采用带基本块的简化三地址码 / CFG，而不是直接从 AST 节点递归拼接字节码。

```ts
type ValueId = number;
type BlockId = number;

interface FunctionIR {
  id: number;
  name?: string;
  params: BindingId[];
  locals: BindingId[];
  blocks: BasicBlock[];
  entry: BlockId;
  sourceRange: { start: number; end: number };
}

interface BasicBlock {
  id: BlockId;
  instructions: IRInstruction[];
  terminator: Terminator;
}
```

IR 指令示意：

```ts
type IRInstruction =
  | { op: "const"; out: ValueId; value: Constant }
  | { op: "load-local"; out: ValueId; binding: BindingId }
  | { op: "store-local"; binding: BindingId; value: ValueId }
  | { op: "binary"; out: ValueId; operator: string; left: ValueId; right: ValueId }
  | { op: "get-property"; out: ValueId; object: ValueId; key: ValueId }
  | { op: "set-property"; object: ValueId; key: ValueId; value: ValueId }
  | { op: "call"; out: ValueId; callee: ValueId; thisArg: ValueId; args: ValueId[] };

type Terminator =
  | { op: "jump"; target: BlockId }
  | { op: "branch"; condition: ValueId; then: BlockId; else: BlockId }
  | { op: "return"; value?: ValueId }
  | { op: "throw"; value: ValueId }
  | { op: "unreachable" };
```

以上是概念接口。正式实现要增加源位置、异常区域、类型/常量信息和验证规则。

### 8.3 IR 验证器

进入寄存器字节码降级之前运行 IR Verifier，检查：

- 所有 Value ID、Binding ID 和 Block ID 有效。
- 所有基本块都有合法终结指令。
- 控制流目标存在。
- 变量读写遵循已定义的作用域规则。
- 不存在非法的未定义临时值。
- 函数返回和异常边符合 IR 约定。

### 8.4 Builder 分层

IR builder 同样按 AST 类别切分在 `ir/builder/` 下，`builder.ts` 只保留函数入口与收尾：

| 文件 | 职责 |
| --- | --- |
| `types.ts` | `UsingResource` / `PreparedMemberRef` 等层间传递的结构 |
| `helpers.ts` | 括号判定、匿名函数判定、`super` 探测、复合赋值归一、可选链解包 |
| `base.ts` | 基本块、指令发射、临时槽、绑定读写（`BuilderBase`） |
| `patterns.ts` | 参数初始化（默认 / rest / 解构）、循环每轮绑定 |
| `expressions.ts` | 表达式降级 |
| `classes.ts` | 类定义、成员定义、私有品牌检查、静态初始化 |
| `statements.ts` | 块、声明、控制流、异常、循环、using 释放 |

分层原则与 Scope 一致：跨层「向上调用」集中在 `BuilderBase` 末尾的 `abstract`
契约里，只在此处列出真正需要向上调用的方法（目前 9 个），其余同层或向下调用
不占声明。这个清单是白名单而非全量 API——新增方法若只被同层/下层调用就不必
登记，被上层调用时编译器会立刻要求补声明。

### 8.5 中端数据流

IR 定型后跑两遍：`propagateConstants`（数据流）→ `optimizeFunctionIR`（窥孔融合
与折叠）→ `shareLocalSlots`。

**常量传播**是前向 must 分析：跟踪每个槽位在所有到达路径上是否恒为同一字面量。
三个容易踩的坑都已在代码里钉死：

- 不动点迭代时，前驱的输出「尚未算出」不能当成空集参与交集，否则循环头的回边
  首轮必然未算，循环体就永远拿不到任何常量。
- 异常处理器入口一律清空事实：异常可能从块内任意一点抛出。
- 被闭包捕获的绑定、sloppy 模式下的映射 `arguments` 形参、`mark-const` 与
  NFE 名称绑定，都不参与传播（前者可被 `store-up` 改写，后者的赋值在运行期
  被静默忽略）。

**替换不是目的**。`load-local` 与 `push-const` 都是 2 字节，把「单边常量」的
读取换成字面量会让窥孔融合失去 `add-locals a b`（3 字节），变成 `load-local` +
`add-const`（4 字节）。所以只在两种情形替换：

1. 另一个操作数也是常量，能一路折成一条 `push-const`；
2. 结果立刻落槽（`store-local` / `init-binding`），体积不变但下游拿到事实。

折叠本身在 `ir/fold.ts`，窥孔融合与数据流共用同一份实现，避免两处语义漂移。

**死存储删除**：常量传播把某临时槽的读全部消掉后，写它的 `store-local` 只剩
丢弃语义，换成栈效应相同的 `pop` 交给窥孔清理。

**比较 + 条件跳转融合**（`cmp-branch`）：块尾的 `load-local2 a b; binary <` 加上
`branch` 终结符，是 `for (…; i < n; …)` / `if (a === b)` 的固定形状。三段展开是

```
LOAD_LOCAL_PAIR a b     3 字节
LESS_THAN                  1 字节
JUMP_IF_FALSE_SHORT 2 字节            → 共 6 字节、三次分发
```

融合后是一条 `cmp-branch a b target`（4 字节、一次分发），比较结果不再经过操作数
栈，`branch` 终结符也退化成「比较为真」那一半的 `jump`。运算符只收比较类
（`< > <= >= === !== == !=`）：它们的结果恒为布尔值，融合不改变可观察行为；两侧
操作数是槽位而非常量/属性读取，所以形状判定只看两条指令，不需要额外的栈高度条件
（`binary` 只吃栈顶两个值，块内更早压入的中间值摸不到）。

这条指令**自带一条出边**（比较为假时跳到 `target`），于是「这个块能到哪」不能
只看终结符：活跃性分析、不可达块消除、验证器栈深度传播、未初始化读分析都要问
同一个问题。答案只在 `ir/successors.ts` 一处给出（`controlSuccessors` 不含异常
处理器，`blockSuccessors` 含）。漏掉这条出边会把仍被跳转到的块当成不可达删掉，
或把仍被读取的临时槽判成死值——这类错误不会立刻崩，只会偶发地错，所以后继
必须有单一真源。

编码上短偏移（i8）优先，越界时由 `build()` 的松弛逻辑升格为绝对跳转形态。带前置
操作数的融合指令不能再用「opcode 就在操作数前一个字节」这个假设，`Fixup` 因此多了
显式的 `opcodePos`。

#### 为什么没有 CSE / 循环不变量外提

不是没做，是**在 JS 语义与当前 IR 形态下收益恒为非正**：

- JS 的 `+ - * /` 对非原始值会走 ToPrimitive，可能调用用户 `valueOf`/`toString`。
  把它复用意味着**少调一次用户代码**，这是可观察的行为改变——除非能证明操作数
  是原始值。
- 属性访问同理：getter 也是用户代码。
- 去掉这些，可证明纯的只剩「装载类」指令（`load-local` / `push-const` /
  `load-this`），每条本来就是 1 条指令；缓存到临时槽再复用要额外付 `dup` +
  `store-local`，指令数只会变多。

真正的出路是先有**值编号 + 类型反馈**（证明某处是数字、某处是数据属性），
在 SSA 形态上做 GVN。这一步依赖 §8.2 里规划的 SSA 化，属于独立的一项工作；
在此之前，中端的能力边界就停在「常量 + 折叠 + 死存储」。

**补记（实测口径）**：把上面的推理换成字节数就很清楚。当前编码是
`1 字节 opcode + 1 字节操作数`，于是 `mul-locals a b` 3 字节、`load-local t`
2 字节、`dup` 1 字节、`store-local t` 2 字节。两处相同运算：

| 方案     | 字节                                                     | 合计 |
| -------- | -------------------------------------------------------- | ---- |
| 各算一次 | `mul-locals` + `mul-locals`                              | 6    |
| CSE      | `mul-locals` + `dup` + `store-local` + `load-local`      | 8    |

要到 4 次复用才打平（12 : 12）。**所以 GVN 在本 ISA 上不是「等 SSA 就能做」，
而是 SSA 化之后仍然为负收益**——除非先改指令编码（零操作数形式的 `load t`）
或引入寄存器 / 栈顶缓存。SSA 化本身的价值在别的方向（更干净的数据流与验证），
不应以 CSE 为理由启动。

## 9. 寄存器 VM ISA 设计

### 9.1 执行模型

Byteveil 使用 **Register VM + Slot Cells** 模型：

- IR 保持栈式数据流，便于前端降级与中端优化；`vm/lower.ts` 在降级时把跨基本块存活的栈值搬到边界寄存器，并生成寄存器指令。
- 每个 VM 帧拥有寄存器数组与词法环境（槽位数组保存 Cell）；闭包共享同一 Cell。
- 函数调用建立 VM Frame；宿主对象和函数作为普通 JavaScript 值参与运算。
- 指令编码固定为 1 字节 Opcode + u16 逻辑操作数（小端）；寄存器、槽位、常量索引、函数索引与跳转目标统一使用 u16。
- 唯一指令真源是 `vm/isa.ts` 的 `ROP`；操作数宽度表在 `vm/transform.ts` 的 `REG_OPERAND_BYTES`，新增指令必须同步更新两者。

### 9.2 指令族

| 指令族 | 示例 | 语义 |
|---|---|---|
| 数据移动 | `LD_CONST` / `LD_UNDEFINED` / `MOV` | 装载常量、undefined 与寄存器搬移 |
| 槽位访问 | `LOAD_LOCAL` / `STORE_LOCAL` / `INIT_BINDING` / `MARK_TDZ` / `MARK_CONST` / `REFRESH_BINDING` | 读写局部槽位，维护 TDZ、const 与块级绑定刷新 |
| 算术 / 比较 | `ADD` … `INSTANCEOF` / `BIN_CONST` / `NEG` … | 读写寄存器并执行 JavaScript 运算语义 |
| 属性与字面量 | `GET_PROP_CONST` / `GET_PROP` / `SET_PROP` / `NEW_OBJECT` / `MAKE_ARRAY` / `MAKE_OBJECT` / `DEFINE_DATA_PROPERTY` / `ARRAY_PUSH` | 属性访问与数组 / 对象字面量快速路径 |
| 控制流 | `JUMP` / `JUMP_IF_FALSE` / `CMP_BRANCH` / `RETURN` / `THROW` / `HALT` / 异常表 | 绝对 u16 跳转与异常边界 |
| 调用与闭包 | `CALL` / `CONSTRUCT` / `MAKE_CLOSURE` / `LOAD_UP` / `STORE_UP` / `LOAD_ARGUMENTS` / `REST` | 显式传入 callee / this / 实参，闭包上值访问 |
| 类与私有成员 | `MAKE_CLASS` / `MAKE_DERIVED_CLASS` / `SUPER_CALL` / `GET_PRIV` / `SET_PRIV` / `BRAND_CHECK` / `MAKE_ACCESSOR` | 类构造、super、私有品牌与访问器 |
| 迭代与资源 | `GET_ITERATOR` / `ITERATOR_OPEN` / `ITERATOR_NEXT` / `ITERATOR_STEP` / `ITERATOR_CLOSE` / `USING` / `DISPOSE` | 迭代协议快速路径与显式资源释放 |
| 异步与生成器 | `AWAIT` / `YIELD` / `YIELD_DELEGATE` / `ASYNC_FROM_SYNC` / `PROLOGUE_END` | 暂停 / 恢复与完成值传播 |
| 全局与模块 | `LOAD_GLOBAL` / `DECLARE_GLOBAL_VAR` / `RESOLVE_GLOBAL` / `LOAD_IMPORT_META` / `DYNAMIC_IMPORT` | 全局绑定、脚本 / 模块语义与动态导入 |

### 9.3 调用约定

`CALL` / `CONSTRUCT` / `SUPER_CALL` 的操作数显式给出 callee、this、参数起始寄存器与参数个数。以下表达式必须保持接收者语义：

```js
fn(value);
obj.method(value);
```

第二种调用中的 `this` 是 `obj`。Runtime 对宿主函数调用使用 `Reflect.apply`，构造调用使用 `Reflect.construct`；对 VM 内部函数则分派到对应 VM Frame。VM 函数句柄保留 `name` / `length` / `prototype` 与函数原型链，使宿主可把它当作普通函数调用。

### 9.4 示例字节码

源码：

```js
function add(a, b) {
  const sum = a + b;
  return sum;
}
```

概念寄存器字节码（u16 操作数省略高位）：

```text
; 槽位 0、1 对应 a、b，槽位 2 对应 sum
LOAD_LOCAL  r0, slot=0
LOAD_LOCAL  r1, slot=1
ADD         r2, r0, r1
STORE_LOCAL slot=2, r2
LOAD_LOCAL  r0, slot=2
RETURN      r0
```

条件分支示意：

```text
LOAD_LOCAL      r0, slot=0
LD_CONST        r1, const=0    ; 0
CMP_BRANCH      r0, r1, BIN_KIND.LT, target=L1
LOAD_LOCAL      r0, slot=0
NEG             r1, r0
RETURN          r1
L1:
LOAD_LOCAL      r0, slot=0
RETURN          r0
```

### 9.5 JavaScript 运算语义

不要假设所有运算数都是数字。JavaScript 的 `+` 可能执行字符串拼接或对象到原始值转换；关系比较、相等和属性访问也有语言规定的转换行为。Runtime 直接借助宿主 JavaScript 运算符与原生属性操作实现受支持的语义，例如 `ADD` 等价于 `a + b`，而不是 `Number(a) + Number(b)`。尚未建模的运算符或特殊语义由资格分析拒绝。

### 9.6 编译侧与运行时边界

- 编译侧模块：`vm/lower.ts`（IR 降级）、`vm/assembler.ts`（汇编与反汇编）、`ir/`、`analysis/`、`frontend/`。这些模块不进入运行时打包图。
- 运行时模块：`vm/interpreter.ts`、`vm/feedback.ts`、`vm/isa.ts`、`vm/module.ts`、`vm/codec.ts`、`vm/compress.ts`、`vm/base64.ts`、`vm/transform.ts` 与 `runtime/` 入口。
- `vm/isa.ts` 的 `ROP` 与 `BIN_KIND` 在压缩打包后会被折叠为数字；`scripts/check-runtime-strings.mjs`（`pnpm run check:runtime`）断言编译侧模块不在打包图里、产物中没有 opcode 名字字符串，且文档站内嵌运行时与当前源码一致。
- `compiled-output.test.ts` 再断言编译产物本身不携带 opcode 名字。

## 10. 字节码容器与序列化

### 10.1 内存表示与调试序列化

`vm/module.ts` 定义 `RegModule`：常量池、函数表（name / paramCount / length / registerCount / slotCount / code / flags）与可选异常表。`serializeRegModule` / `decodeRegModule` 提供带标签的 JSON 文本往返，优先保证可读与可逆，供测试与调试使用；产物使用 `vm/codec.ts` 的 v18 紧凑二进制容器。

### 10.2 v18 二进制容器（BVRG）

`encodeRegModuleBinary` / `decodeRegModuleBinary` 实现小端定长字段容器，当前版本 `REG_BINARY_VERSION = 18`：

```text
Magic "BVRG"            (4 字节)
version                 u16 (18)
opcodeCount             u32 (= ROPCODE_COUNT)
seed                    u32 (字符串掩码种子)
compression             u8  (0 = 原始载荷；1 = LZSS 压缩)
  ├─ 0：payload 原样
  └─ 1：payloadLength u32 + LZSS 压缩后的 payload
payload =
    constantCount u32 + 常量池条目
    functionCount u32 + 函数表（flags u8 / paramCount u8 / length u16 /
                              registerCount u16 / slotCount u16 /
                              name string / codeLength u32 / code）
    exceptionCount u32 + 异常表（functionId u32 / start u32 / end u32 /
                              handler u32 / kind u8 / handlerReg u16）
```

常量按类型使用 1 字节标签（undefined / null / boolean / number / bigint / string / regexp）；字符串按 seed 做字节掩码，非 ASCII 字符串用 UTF-16 码元以保留孤立代理项。

编码前调用 `validateRegModule` 校验指令宽度、常量索引、函数索引、跳转目标与异常区间；解码端检查魔数、版本、Opcode 数量、flags、截断、尾部多余字节与压缩载荷上限。修改容器格式必须同步提升 `REG_BINARY_VERSION` 并更新测试与 changeset。

### 10.3 混淆选项

- `seed`：设置字符串掩码种子；相同 seed 产出相同字节序列。
- `obfuscation.constantPoolShuffle`：按 seed 置换常量池顺序（`vm/transform.ts` 的 `permuteRegConstantPool`）。
- `compression`：载荷使用自研 LZSS（控制字节 + 最多 8 个字面 / 距离-长度条目），仅在压缩后确实更小时采用。
- 产物不写十进制字节数组，而是通过 `encodeBase64` 写成 base64 字符串；`createRuntime()` 同时接受 `Uint8Array` 与 base64 字符串。

### 10.4 反汇编与检查

`disassembleRegModule` 输出常量池、函数表与代码字节；`regInstructionSize` / `REG_OPERAND_BYTES` 与 `collectUsedRegOpcodes` 供工具与 Opcode 白名单校验使用。CLI 的 `byteveil inspect` 基于这些入口实现。发布产物仍可被逆向，反汇编只用于开发调试与差分测试。

## 11. VM Runtime

### 11.1 Runtime 组成

```text
Runtime
 ├── base64 / 容器解码（v18 BVRG）
 ├── 常量池与函数表恢复
 ├── 运行前校验（validateRegModule / supportedOpcodes）
 ├── 寄存器 VM 解释器（帧栈、寄存器文件、槽位 Cell 环境）
 ├── 反馈向量与安全内联缓存
 ├── 宿主互操作与异常桥接
 └── async / generator 调度
```

运行时只维护一份实现：`runtime/create-runtime.ts` 负责解码与创建句柄，`vm/interpreter.ts` 负责执行，`runtime/arguments.ts` 与 `runtime/bare-array.ts` 提供 arguments 对象与内部数组辅助。全部语法特性一起装配，不存在按特性拆分的精简入口。

### 11.1.1 可导入运行时与字节输入

- 使用方（或其构建插件）`import { createRuntime } from "byteveil/runtime"`；`obfuscate()` 默认可让产物不内嵌运行时，只引用 `createRuntime`。
- Vite / Rollup / Webpack 插件会自动在模块顶部插入该 import；也可用 `runtime: { mode: "import" }` 让 `obfuscate()` 直接写入 import（需 `format: "module"`）。
- 运行时输入可以是 `Uint8Array` 容器，也可以是产物中的 base64 字符串；base64 只影响传输层，解码后仍走同一容器与指令校验。
- 种子写入容器头部，`createRuntime(bytes)` 自描述、无需额外参数。
- 可选 `supportedOpcodes` 白名单在创建期调用 `validateRegModule`，发现白名单外的 Opcode 立即报错。
- 改写过的产物以 `/* byteveil:v1 */` 开头（`PRODUCT_MARKER`）。构建插件靠它判断「已处理过」；源码自带 `createRuntime` 绑定、产物没有初始化行时，同一位置换成 `MISSING_RUNTIME_MARKER`。

### 11.1.2 内嵌运行时：文档站与导出产物共用一份 min 产物

`runtime: { mode: "inline" }` 时产物自包含（把打包好的运行时前置进产物）。这份文本有两个消费方：文档站 Playground 以 `?raw` 引入，同时它也就是用户导出产物里内嵌的那段运行时。

运行时是机器代码，用户读的是虚拟化后的业务代码。构建口径唯一写在 `scripts/runtime-bundle.mjs`：

- `format: "iife"` + `globalName: "__bvRuntime"`，末尾一行 `var createRuntime = __bvRuntime.createRuntime;` 把入口导出提成同作用域的局部变量。
- `minify: true` + `legalComments: "none"`。
- 门禁 `scripts/check-runtime-strings.mjs` 断言 min 形态、边界模块、无 opcode 名字，以及 `runtime-inline.js` / `runtime-inline.json` 与当前源码逐字节一致。生成物已加入 `.prettierignore`。

展示层折叠产物头部那段压缩运行时（`inlineRuntimeRange()` 定位），折叠只改显示，复制 / 下载取 `output` 原文。「体积分解」始终统计完整产物，未内嵌时运行时由宿主提供。

### 11.2 VM Frame

```ts
interface Frame {
  functionId: number;
  fn: RegFunctionEntry;
  code: Uint8Array;
  pc: number;
  regs: unknown[];
  env: Env;                // { cells: Cell[], parent?: Env }
  argv: readonly unknown[];
  thisValue: unknown;
  pendingDest: number;
  brand: unknown;
  homeObject: unknown;
  derived: boolean;
}
```

- 寄存器文件 `regs` 每帧拥有；跨块栈值在降级阶段搬到边界寄存器，因此帧没有操作数栈。
- 局部槽位保存在环境记录的 `cells` 数组中，每个 Cell 记录值与状态（已初始化 / TDZ）；闭包捕获时共享同一 Cell。
- 函数调用通过显式帧栈建立 / 返回；异常处理由异常表按 `functionId + pc` 查找 handler。
- 生成器与 async 函数在挂起时保留帧与寄存器状态，恢复时继续执行。

### 11.3 解释器骨架

以下为简化示意，省略帧栈、跳转、异常与输入校验：

```ts
function step(code: Uint8Array, regs: unknown[], constants: unknown[]): unknown {
  let pc = 0;
  while (pc < code.length) {
    const op = code[pc++];
    switch (op) {
      case ROP.LD_CONST: {
        const dst = readU16(code, pc); pc += 2;
        const idx = readU16(code, pc); pc += 2;
        regs[dst] = constants[idx];
        break;
      }
      case ROP.ADD: {
        const dst = readU16(code, pc); pc += 2;
        const left = readU16(code, pc); pc += 2;
        const right = readU16(code, pc); pc += 2;
        regs[dst] = (regs[left] as any) + (regs[right] as any);
        break;
      }
      case ROP.RETURN: {
        const src = readU16(code, pc); pc += 2;
        return regs[src];
      }
      default:
        throw new Error(`Unknown opcode: ${op}`);
    }
  }
  return undefined;
}
```

真实 Runtime 使用带边界检查的读取器与预计算的指令宽度表，禁止每个 Opcode 分支各自忽略边界。

### 11.4 Opcode Dispatcher 与反馈

- 解释器使用 `switch` 分发 130 条 `ROP` 指令；操作数统一 u16，按 `REG_OPERAND_BYTES` 推进 `pc`。
- `FeedbackVector` 记录二元运算反馈、调用点缓存与属性读写内联缓存；属性缓存只在描述符、原型与对象状态仍匹配时命中，否则回退通用路径。
- 性能改动必须以 `benchmarks/` 的差分数据为准，不以分发方式或内联数量的直觉替代测量。

### 11.5 宿主互操作

VM 不重新实现 DOM、Fetch、Console、Node.js API 等宿主能力：

- 全局标识符解析走 `LOAD_GLOBAL` / `RESOLVE_GLOBAL` 等指令与全局对象桥接；
- 属性读写通过 `GET_PROP_CONST` / `SET_PROP` 等指令访问宿主对象；
- 普通调用通过 `Reflect.apply`，构造调用通过 `Reflect.construct`；
- 错误与值在 VM 与宿主之间原样传递。

示例：

```js
console.log("hello");
```

概念寄存器指令：

```text
LOAD_GLOBAL  r0, "console"
LD_CONST     r1, "log"
MOV          r2, r0
LD_CONST     r3, "hello"
CALL         r4, r1, this=r2, args=r3..r3, argc=1
```

`CALL` 必须携带原始接收者作为 thisArg，不能只取出 `console.log` 后作为普通函数无接收者调用。

### 11.6 Promise 与异步能力

把 Promise 当作普通宿主对象值传递不等于支持 `async / await`。完整的 `await` 语义需要 VM 可暂停执行、保存 continuation、在 Promise settle 后恢复，并正确处理异常传播和微任务顺序。

当前实现通过挂起 / 恢复状态与 Promise 调度支持 `async / await`、生成器与异步生成器；微任务时机由 Test262 与单元测试验证，能力判定仍以支持矩阵和差分测试为准。

## 12. 混淆与字节码保护

### 12.1 当前保护手段

1. 受限 JS 编译为自定义寄存器字节码，产物不携带源码与指令名。
2. `seed` 控制常量池字符串字节掩码，可选 `obfuscation.constantPoolShuffle` 置换常量池顺序。
3. 可选 LZSS 载荷压缩（`compression: true`）。
4. v18 二进制容器提供版本 / 魔数 / 边界校验；`supportedOpcodes` 监控产物实际使用的 Opcode 子集。
5. 源码局部替换保留原始源码其他部分，只替换目标函数。

### 12.2 可复现性

相同源码、选项与 seed 必须产出逐字节相同的产物。编码顺序固定，不依赖随机数或环境相关状态；不同 seed 改变字符串掩码与常量池布局，但不改变逻辑语义。

### 12.3 变换约束

- 混淆变换必须保持字节码语义；每个中端优化都有 IR 验证与差分测试。
- 为相同种子提供可复现构建能力，方便回归定位。
- 种子不能被当成加密密钥；Base64、字节掩码或简单压缩都不构成加密。
- 生产构建不携带 opcode 名字与操作数形状元数据。

### 12.4 Runtime 边界与产物形态

运行时是单一完整入口，全部语法特性一起装配，不按 Opcode 拆出精简版本。`obfuscate` 返回 `{ code, diagnostics, usedOpcodes }`，`usedOpcodes` 是本次产物实际使用的逻辑 Opcode 并集；`createRuntime(bytes, { supportedOpcodes })` 可在创建期校验白名单。

`obfuscate` 以函数粒度工作：所有候选函数逐个尝试，成功者生成包装器与运行时实例；失败者在 `fallback: "native"` 下保留原生并给出 `BYV101`，默认 `fallback: "error"` 直接中断构建，`BYV100` 汇总成功数量。候选函数嵌套在另一个候选函数体内时随外层一并虚拟化（`BYV104`）。`aggregate: "module"` 由 `relocateFunctionGroups` 把多个目标搬到互不重叠的编号空间后编进同一个模块，共享常量池、函数表与运行时实例。

目标函数引用宿主作用域绑定时按 `hostBindings` 处理（默认 `"bridge"`）：模块顶层声明编译成 getter / setter 活桥接（`BYV106`），外层函数作用域内的绑定无法桥接，构建期以 `BYV108` 拒绝；未桥接的同名声明给出 `BYV107` 警告。

`obfuscate` 的产物输出方式由 `runtime` 判别联合决定：`none`、`import`（仅 module）或 `inline`。运行时打包边界由 `scripts/check-runtime-strings.mjs` 与 `runtime-bundle.test.ts` 守卫。

## 13. 公共 API 与 CLI

### 13.1 配置接口

```ts
export interface ObfuscateOptions {
  sourceType?: "script" | "module";
  ecmaVersion?: "latest" | number;
  functionName?: string;
  selection?: "auto" | "annotated";
  format?: "module" | "iife";
  seed?: number;
  fallback?: "native" | "error";
  hostBindings?: "bridge" | "off" | "error";
  runtime?:
    | { mode: "none" }
    | { mode: "import"; specifier?: string }
    | { mode: "inline"; source: string };
  bytecode?: Uint8Array;
  functionId?: number;
  compression?: boolean;
  globalCode?: boolean;
  moduleBody?: boolean;
  aggregate?: "function" | "module";
  obfuscation?: { constantPoolShuffle?: boolean };
}
```

### 13.2 API 示例

```ts
import { obfuscate } from "byteveil";

const result = await obfuscate(sourceCode, {
  sourceType: "module",
  selection: "annotated",
  fallback: "error",
  runtime: { mode: "import" },
  seed: 2026,
  compression: true,
  obfuscation: { constantPoolShuffle: true },
});

console.log(result.code);
```

### 13.3 CLI 示例

```bash
# 列出候选函数
byteveil list src.js

# 基础构建
byteveil build src.js -o protected.js

# 检查产物与字节码容器
byteveil inspect protected.js

# 可复现构建（仅用于调试/回归）
byteveil build src.js -o protected.js --seed 123456
```

随机种子不应包含敏感数据。调试报告可能泄露函数名和源码位置，发布流程需要允许关闭。

### 13.4 Byteveil 命名规范

以下是项目内部统一采用的命名方案。它们是架构命名约定，不代表 npm 包名、GitHub 仓库名或商标已经完成可用性审查；正式发布前应单独检查名称冲突。

| 项目元素 | 统一名称 |
|---|---|
| 项目 / GitHub 仓库 | `Byteveil` / `byteveil` |
| 主 npm 包 / 公共 API | `byteveil` |
| CLI 命令 | `byteveil` |
| 核心内部包（可选 workspace） | `@byteveil/core` |
| CLI 内部包（可选 workspace） | `@byteveil/cli` |
| 公共配置类型 | `ObfuscateOptions` |
| 配置文件 | `byteveil.config.ts` |
| 默认输出文件 | `byteveil.js` |
| Runtime 标识 | `ByteveilRuntime` |

对外 API 优先从主包 `byteveil` 导出。`@byteveil/core` 和 `@byteveil/cli` 仅在确有独立发布与复用需求时再拆分，MVP 不必为了 monorepo 形式增加额外复杂度。

主入口只放稳定 API：`obfuscate`、`compile`、`createRuntime`、诊断、字节码容器与反汇编、产物拼装。
IR、字节码构建器、执行桥接等实现构件在 `@byteveil/core/advanced`，不承诺兼容；
`0.x` 期间每多一个主入口导出，就多一份兼容负担。

## 14. 项目目录结构

```text
Byteveil/
├── packages/
│   ├── core/
│   │   └── src/
│   │       ├── frontend/
│   │       │   ├── parser/               # Acorn 适配器、AST 类型与 Parser 接口
│   │       │   └── ast/                  # 遍历、节点断言、指令注释
│   │       ├── analysis/                 # 作用域、绑定、资格与动态代码检查
│   │       ├── ir/                       # 栈式数据流 IR、优化、函数裁剪、槽位与验证
│   │       │   ├── nodes.ts
│   │       │   ├── constants.ts
│   │       │   ├── builder.ts + builder/
│   │       │   ├── optimizer.ts
│   │       │   ├── constant-prop.ts
│   │       │   ├── fold.ts
│   │       │   ├── prune.ts
│   │       │   ├── relocate.ts
│   │       │   ├── slots.ts
│   │       │   └── verifier.ts
│   │       ├── vm/                       # 寄存器 VM：编译与执行共用的后端
│   │       │   ├── isa.ts                # ROP / BIN_KIND 与操作数定义
│   │       │   ├── module.ts             # RegModule 与 JSON 调试序列化
│   │       │   ├── lower.ts              # IR → 寄存器字节码降级
│   │       │   ├── assembler.ts          # 汇编、标签回填与反汇编
│   │       │   ├── codec.ts              # v18 BVRG 二进制容器
│   │       │   ├── compress.ts           # LZSS 压缩 / 解压
│   │       │   ├── base64.ts             # 文本传输编码
│   │       │   ├── transform.ts          # 宽度表、结构校验、Opcode 集合与常量池置换
│   │       │   ├── feedback.ts           # 反馈向量与内联缓存结构
│   │       │   ├── interpreter.ts        # 寄存器解释器
│   │       │   └── index.ts
│   │       ├── backend/
│   │       │   ├── output/
│   │       │   │   ├── source-patcher.ts
│   │       │   │   └── bundle.ts
│   │       │   └── execute.ts            # 编译结果 → 运行时执行桥接
│   │       ├── runtime/
│   │       │   ├── loader.ts             # createRuntime 再导出
│   │       │   ├── create-runtime.ts     # 容器解码与运行时句柄
│   │       │   ├── arguments.ts          # arguments 对象构造
│   │       │   └── bare-array.ts         # 截断原型链的内部数组
│   │       ├── runtime-entry.ts          # 运行时子路径入口
│   │       ├── obfuscate/                # 宿主桥接、模块体改写、变量改名
│   │       ├── diagnostics/
│   │       ├── compile.ts                # 编译入口
│   │       ├── obfuscate.ts              # 混淆与产物拼装
│   │       ├── index.ts                  # 稳定公共 API
│   │       └── advanced.ts               # 进阶 API（IR / VM / 执行桥接）
│   └── cli/
│       └── src/
│           ├── app.ts
│           ├── cli.ts
│           ├── index.ts
│           └── runtime.ts
├── tests/                                # 跨包集成 / 差分 / Test262 测试
├── benchmarks/
├── docs/
├── scripts/                              # 运行时打包与门禁脚本
├── package.json
├── tsconfig.json
└── README.md
```

## 15. 测试策略

### 15.1 单元测试

每个模块独立测试：Parser Adapter、Visitor、Scope Analyzer、Eligibility Analyzer、IR Builder、Verifier、Lowering、Codec 和 Runtime。

### 15.2 差分测试

对同一输入分别执行原始函数和虚拟化函数，比较：

- 返回值。
- 抛出的错误类型和值（在明确支持的范围内）。
- 外部可观察副作用。
- 调用顺序和调用参数。
- `this` 和属性访问行为（仅当相应能力已标记 Supported）。

不要只比较 JSON 序列化结果。对象身份、`undefined`、NaN、负零、异常和副作用可能无法通过简单 JSON 对比体现。

### 15.3 测试分层

1. **Parser Tests**：语法解析、注释位置、错误位置。
2. **Scope Tests**：遮蔽、提升、块作用域和捕获变量。
3. **IR Tests**：每个受支持 AST 结构对应预期 CFG。
4. **Bytecode Tests**：v18 容器编码/解码往返、Opcode 宽度与边界、常量池置换与压缩。
5. **Runtime Tests**：寄存器 Opcode 语义、帧管理、反馈缓存和宿主调用。
6. **Differential Tests**：原生 JS 与 VM 执行结果对比。
7. **Integration Tests**：浏览器与 Node.js 中的最终文件。
8. **Fuzz Tests**：随机生成受支持子集程序，比较原生执行与 VM 执行。

### 15.4 性能指标

至少测量：

- 编译耗时。
- 原始源码体积与输出体积。
- Runtime 固定开销。
- 每个虚拟化函数增加的字节数。
- 原生函数与 VM 函数的执行时间比。
- 函数调用密集型、算术密集型和属性访问密集型基准。

性能目标应基于基准数据制定，而不是在架构阶段写下未经验证的百分比。

## 16. 当前实现状态

以下能力已经落地，架构设计不再按阶段计划描述：

- **前端**：Acorn Parser Adapter、`@virtualize` / `@native` 指令、函数发现与资格分析。
- **编译**：作用域与绑定、栈式数据流 IR 及验证、寄存器字节码降级、v18 容器编解码与反汇编。
- **运行时**：寄存器解释器、闭包环境、异常表、类与方法、迭代器、`async/await`、显式资源管理。
- **输出**：局部源码替换、IIFE / ESM 产物、可导入 / 内联 / 自定义运行时接入。
- **工程化**：种子字符串掩码、常量池扰动、LZSS 压缩、指令融合、可复现构建、CLI、Vite / Rollup / Webpack 插件、性能基准。
- **验证**：Vitest 单元 / 差分 / 集成测试，Test262 语法层按需诊断。

当前支持范围以 [docs/guide/supported-syntax.md](./docs/guide/supported-syntax.md)
为准；后续方向见 [ROADMAP.md](./ROADMAP.md)。

## 17. 主要风险与应对

| 风险 | 影响 | 应对方式 |
|---|---|---|
| JS 语义边界过多 | 错误执行、难以定位 | 以支持矩阵收窄范围；Eligibility Analyzer 明确拒绝 |
| 闭包实现复杂 | 变量共享和生命周期错误 | 独立设计 Environment Record / Cell，并差分测试 |
| `this` / `arguments` 语义偏差 | 常见业务逻辑不兼容 | 定义调用约定；不支持形态由资格分析拒绝 |
| AST Parser 与语义实现耦合 | 未来换 Parser 成本高 | Parser Adapter + 内部 IR |
| 全文件 Generator 引入格式变化 | Diff 大、注释丢失或格式改变 | 保留原始源码，只做局部范围替换 |
| Runtime 体积固定 | 输出体积大 | 单一完整运行时，按需选择 import / inline；LZSS 压缩载荷 |
| VM 执行性能下降 | 热路径明显变慢 | 选择性虚拟化、基准测试和热路径排除 |
| 混淆策略增加维护成本 | 变换 Bug 难定位 | Pass 独立、可关闭、有输入输出验证 |
| 过度承诺保护强度 | 使用者误判安全边界 | 文档明确可逆向性和客户端限制 |

## 18. 发布验收标准

发布前至少确认：

- `pnpm run format:check`、`lint`、`typecheck`、`test`、`build` 全部通过。
- 新增语法已更新支持矩阵，并补充原生 vs VM 的差分测试。
- 构建插件在 Vite / Rollup / Webpack 的真实构建中通过。
- README 与文档中的支持范围、回退行为和保护边界与实际一致。

## 19. 技术决策

**默认技术选型：**

```text
Language:          TypeScript
Parser:            Acorn
AST Walker:        acorn-walk + custom contextual visitor
Scope Analysis:    Custom
Intermediate IR:   Custom CFG stack-style IR + verification
Bytecode:          Custom versioned register ISA (v18 BVRG)
Execution Model:   Register VM + slot cells
Runtime:           Embedded JavaScript register interpreter
Source Rewriting:  Source-range patching (no full-file generator)
Testing:           Unit + differential + integration + fuzz tests
```

**不纳入核心依赖：**

- `@babel/core`
- `@babel/traverse`
- `@babel/generator`
- Babel Presets
- TypeScript Compiler API（除非未来要直接处理 TS 类型语法）

`@babel/parser` 可以作为未来的可选 Parser Adapter，但不应成为核心 IR 或 Runtime 的依赖。

最重要的工程原则是：**先把“受限 JavaScript → IR → 字节码 → VM 正确执行”做扎实，再投入多态 Opcode 和高级混淆。** 项目统一以 **Byteveil** 为品牌名称；发布前再核验 `byteveil` 的仓库、包名与商标可用性。 一个支持范围清晰、语义正确、容易测试的轻量 VM，比一个依赖庞大但无法稳定处理 JavaScript 语义的混淆器更有长期价值。

## 20. 参考资料

- Acorn README：<https://github.com/acornjs/acorn>
- Acorn npm：<https://www.npmjs.com/package/acorn>
- acorn-walk：<https://www.npmjs.com/package/acorn-walk>
- ESTree Spec：<https://github.com/estree/estree>
- Babel Parser 文档（作为未来可选 Parser 的能力参考）：<https://babel.dev/docs/babel-parser>

---

> 本文是架构基线，不是完整 ECMAScript 兼容性承诺。任何新语法或 VM 能力加入 Supported 状态之前，都必须经过语义设计、实现、差分测试和回归测试。
