# Byteveil — JavaScript VM 虚拟化混淆引擎架构设计书

> 文档版本：v0.3  
> 状态：Architecture Draft  
> 项目名称：`Byteveil`  
> 项目定位：JavaScript Bytecode Virtualization & Obfuscation Engine  
> 核心路线：TypeScript 工具链 + Acorn Parser + 自研 Scope/IR/Bytecode + JavaScript Stack VM  
> 关键决策：**不依赖 Babel 全家桶；MVP 不包含 Babel Parser、Babel Traverse 或 Babel Generator。**

---

## 0. 本版变更摘要

相较于 v0.2，本版正式采用 **Byteveil** 作为项目名称，并统一仓库、npm 包、CLI、API 与目录命名。

相较于 v0.1，本版调整了前端依赖和源码输出方式：

1. 使用 **Acorn** 解析标准 JavaScript，使用 **acorn-walk** 提供基础 AST 遍历能力。
2. 自研 AST Adapter、Visitor、Scope Analyzer、IR 和 Bytecode Compiler，核心语义不绑定 Acorn 节点类型。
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
4. **Runtime 最小化。** 根据实际字节码功能裁剪解释器分支和辅助函数。
5. **可调试、可反汇编、可差分测试。** 开发模式保留逻辑 Opcode 和调试元数据，发布模式再进行物理编码与裁剪。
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
| Runtime | 自研 TypeScript | 在 JS 宿主中解释执行字节码 | 是，按需裁剪 |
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

Acorn 不会自动进入用户最终执行的 VM 文件。真正影响浏览器产物大小的，是 VM Runtime 的实现、Runtime Feature 裁剪结果、字节码编码和封装方式。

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
| Bytecode Compiler | IR → 逻辑 Opcode | 最终物理 Opcode 随机映射 |
| Bytecode Transformer | 物理 Opcode/操作数变换 | 声称提供绝对机密性 |
| Serializer | 函数表、常量池、代码段序列化 | 执行字节码 |
| Runtime Generator | 生成和裁剪 JS VM Runtime | 解析用户源码 |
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

#### F. IR → Bytecode

先生成稳定、可读、可反汇编的逻辑字节码。完成正确性测试后，再执行物理 Opcode 映射、操作数编码和布局变换。

#### G. Runtime 生成

根据字节码使用到的功能生成精简 Runtime。MVP 可以先生成固定 Runtime；有了覆盖率和体积数据后，再做按需裁剪。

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

interface EnvironmentRecord {
  parent?: EnvironmentRecord;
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

进入 Bytecode Compiler 之前运行 IR Verifier，检查：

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

## 9. Bytecode ISA 设计

### 9.1 执行模型

建议使用 **Stack-based VM + Local Slots** 的混合模型：

- 表达式通过操作数栈求值。
- 局部变量放入固定索引的 Local Slots，避免频繁进行名称查找。
- 函数调用建立 VM Frame。
- 宿主对象和函数作为普通 JavaScript 值参与运算。

与纯 Stack VM 相比，Local Slots 能简化变量读取并帮助优化；与纯 Register VM 相比，首版编译器更容易实现。

### 9.2 首批逻辑 Opcode

| Opcode | 操作数 | 语义 |
|---|---|---|
| `NOP` | 无 | 空操作 |
| `PUSH_CONST` | constantIndex | 压入常量 |
| `PUSH_UNDEFINED` | 无 | 压入 undefined |
| `LOAD_LOCAL` | slot | 读取局部槽位 |
| `STORE_LOCAL` | slot | 写入局部槽位 |
| `LOAD_GLOBAL` | nameIndex | 读取宿主全局标识符 |
| `GET_PROPERTY` | 无 | 对栈顶对象取属性 |
| `SET_PROPERTY` | 无 | 设置对象属性 |
| `DUP` | 无 | 复制栈顶 |
| `POP` | 无 | 弹出栈顶 |
| `ADD` | 无 | 执行 JavaScript 加法语义 |
| `SUB` | 无 | 减法 |
| `MUL` | 无 | 乘法 |
| `DIV` | 无 | 除法 |
| `EQUAL_STRICT` | 无 | 严格相等 |
| `LESS_THAN` | 无 | 小于比较 |
| `NOT` | 无 | 逻辑非 |
| `JUMP` | target | 无条件跳转 |
| `JUMP_IF_FALSE` | target | 条件为假时跳转 |
| `CALL` | argc | 调用普通函数，调用约定包含 thisArg |
| `CONSTRUCT` | argc | 构造调用（后续阶段） |
| `RETURN` | 无 | 返回当前 VM 函数 |
| `THROW` | 无 | 抛出当前栈顶值 |
| `HALT` | 无 | 结束顶层 VM 程序 |

指令表是逻辑 ISA。实际物理 Opcode 数字由构建期映射产生，不能让编译器前端直接硬编码混淆后的编号。

上表是首版的最小集合，**编号的唯一真源是 `bytecode/isa.ts`**；操作数形状
与编码长度在 `bytecode/opcodes.ts`（运行时只引这一个，见 §9.6）。后续为削减
分发次数补入的融合指令族，语义都是几条基础指令的固定组合，压缩的是编码与分发而
不是语义：

| 族 | 展开形态 | 融合后 |
|---|---|---|
| `ADD/SUB/MUL_LOCALS` | `LOAD_LOCAL_PAIR a b; ADD/SUB/MUL` | 1 条 3 字节 |
| `INCREMENT_LOCAL` / `DECREMENT_LOCAL` | `LOAD_LOCAL s; TO_NUMERIC; INC/DECREMENT_NUMERIC; STORE_LOCAL s` | 1 条 2 字节 |
| `ADD/SUB/MUL/DIV/MOD_ACCUMULATE_LOCAL` | `ADD/SUB/MUL/DIV/MOD_LOCALS a b; STORE_LOCAL a` | 1 条 5 字节 |
| `CMP_*_LOCALS(_SHORT)` | `LOAD_LOCAL_PAIR a b; LESS_THAN/GREATER_THAN/…; JUMP_IF_FALSE_SHORT` | 1 条 4 字节（含条件跳转） |

**读改写融合的语义顺序**：`INC_*` 与 `*_ACCUM_LOCAL` 都是把「读槽 → 计算 → 写回
同一槽」压成一条指令，运行时必须逐项保留展开形态的检查顺序：读两个槽（TDZ 检查）
→ 计算（可能调用用户的 `valueOf`）→ 检查目标槽的 `constant` / `fnNameBinding` /
tdz → 写回。顺序换了会改变抛错时机，例如 `const c = { valueOf(){…} }; c += b`
必须在 `valueOf` 执行之后才抛 `TypeError`。因此优化器不按 `protectedBindings`
排除累加的目标——检查留在运行时，语义自然与展开一致。右操作数是编译期常量时
走 `BINARY_CONST`，不产生累加指令。

带 `_SHORT` 后缀的是 i8 相对偏移形态，越界时升格为不带后缀的绝对跳转形态；
两种形态共享同一套求值顺序（TDZ 检查 → 可能调用用户代码的比较 → 按结果跳转）。

### 9.3 调用约定

调用指令必须保留 JavaScript 的接收者语义。以下表达式不能混为一谈：

```js
fn(value);
obj.method(value);
```

第二种调用中的 `this` 通常是 `obj`。建议 IR 的 Call 显式包含 `callee`、`thisArg` 和参数列表；Bytecode 可以在压栈时明确组织这些值。

Runtime 对宿主函数调用优先使用 `Reflect.apply(fn, thisArg, args)`，构造调用在支持阶段使用 `Reflect.construct`。对 VM 内部函数，应使用 VM Function Handle，并在 Runtime 中分派到对应 VM Frame。

### 9.4 示例字节码

源码：

```js
function add(a, b) {
  const sum = a + b;
  return sum;
}
```

概念字节码：

```text
; 参数 a、b 对应局部槽位 0、1；sum 对应槽位 2
LOAD_LOCAL      0
LOAD_LOCAL      1
ADD
STORE_LOCAL     2
LOAD_LOCAL      2
RETURN
```

条件分支示意：

```js
function abs(n) {
  if (n < 0) return -n;
  return n;
}
```

```text
LOAD_LOCAL      0
PUSH_CONST      0        ; 0
LESS_THAN
JUMP_IF_FALSE   L1
LOAD_LOCAL      0
NEGATE
RETURN
L1:
LOAD_LOCAL      0
RETURN
```

### 9.5 JavaScript 运算语义

不要假设所有运算数都是数字。JavaScript 的 `+` 可能执行字符串拼接或对象到原始值转换；关系比较、相等和属性访问也有语言规定的转换行为。

首版可在 Runtime 中借助宿主 JavaScript 运算符和原生属性操作实现所支持的语义，避免不必要地重写 ECMAScript 抽象操作。例如 `ADD` 的执行逻辑应最终等价于 `a + b`，而不是默认 `Number(a) + Number(b)`。

对于尚未建模的运算符或特殊语义，资格分析器应拒绝虚拟化。

### 9.6 指令集分层：数值层与语义层（运行时零字符串）

指令集的元数据一份是**给人读的**（名字、操作数形状、特性归属），一份是**运行时
要用的**（这条指令多长、跳转目标在哪）。两者混在一张表里，运行时就会被迫背上
全部字符串——历史上 `isa.ts` 就是一张 197 条的 `{ name, operand, owner }` 表，
因为 `decoder` 需要「长度 + 跳转形状」而被整包拖进运行时（打包后约 17.5 KB）。

现在拆成两层：

| 模块 | 内容 | 谁引用 | 含字符串 |
|---|---|---|---|
| `opcodes.ts` | `LAYOUT_*` 数字枚举、`OPCODE_LAYOUT`（下标 = 逻辑编号，值 = 形状）、`instructionSize` / `targetOffset` / `isShortTarget` / `operandCount` | 运行时（`decoder` / `opcode-map`）与编译器 | **否** |
| `isa.ts` | `OP` 编号表（名字就是键）、`opcodeName` / `layoutLabel` | 编译器、反汇编器、文档、校验脚本 | 是 |

几条刻意的取舍：

- **名字只写一次**：就是 `OP` 的键，`opcodeName` 在模块加载时建一张反查表。
  旧的表里每条指令都把名字重写一遍（`[OP.LOAD_LOCAL]: { name: "LOAD_LOCAL" }`），
  既容易改漏，也是运行时包里最大的一块字符串。
- **形状用数字不用字符串**：`operand: "slots2-const-target-short"` 这类标签既难读，
  又让解码器每解释一条指令都要做两三次字符串比较。现在是一张 197 字节的布局表，
  判定全走数字；人读的标签只在反汇编 / 快照里用 `layoutLabel()` 现算。
- **特性归属不再下沉到指令表**：运行时只有一个完整入口，按需组合已被移除；
  处理器分布在多个模块只是代码组织，不需要在指令表里标注归属。
- **边界有门禁**：`scripts/check-runtime-strings.mjs`（`pnpm run check:runtime`，
  也由 `runtime-bundle.test.ts` 在 `pnpm test` 里跑）打包运行时入口后断言
  `isa.ts` 不在打包图里、产物中没有任何 opcode 名字或形状标签；`compiled-output.test.ts`
  再断言编译产物本身也不携带这些名字。

效果：运行时入口打包（未压缩）217.9 KB → 200.3 KB，**min 后 104.0 KB → 88.8 KB
（−15.2 KB，−14.6%）**；冷启动（解码 + 校验 + `createRuntime`，7 µs 量级）与热执行
都在噪声内——这条改动买的是体积与可读性，不是速度。

## 10. 字节码容器与序列化

### 10.1 逻辑容器结构

建议定义版本化二进制容器，不直接依赖 JavaScript 源码字符串保存全部指令：

```text
+-------------------------------+
| Magic / Format Version        |
+-------------------------------+
| Runtime Feature Flags         |
+-------------------------------+
| Constant Pool                 |
+-------------------------------+
| Function Table                |
+-------------------------------+
| Code Section                  |
+-------------------------------+
| Exception Table (optional)    |
+-------------------------------+
| Debug Metadata (dev only)      |
+-------------------------------+
```

建议字段：

- `magic`：固定标识，便于快速拒绝错误输入。
- `formatVersion`：字节码格式版本。
- `featureFlags`：声明所需 Runtime 特性。
- `constantPool`：数字、字符串、布尔值、null、undefined 等常量。
- `functionTable`：参数数量、局部变量数、代码偏移、代码长度和函数标志。
- `code`：Opcode 和操作数数据。
- `exceptionTable`：后续加入异常区域时使用。
- `debugMetadata`：开发模式可选，生产默认移除。

### 10.2 编码格式

MVP 可以先使用紧凑的 `Uint8Array`，多字节整数采用明确约定的无符号/有符号变长整数编码。必须规定字节序、溢出行为和解码边界检查。

不要在首版同时引入过多二进制花样。先保证：

- 编码器和解码器互为可逆操作。
- 非法 Opcode、越界常量索引和非法跳转会被拒绝。
- 格式有版本号。
- 对输入长度和容器长度设置上限，避免意外内存消耗。

### 10.3 已实现容器布局

当前实现（`FORMAT_VERSION = 16`）的实际布局。计数、索引与偏移都使用无符号
LEB128 变长整数（下称 `varuint`），小数值只占 1 字节：

```text
Magic "BVBC"            (4 字节)
formatVersion           u8
featureFlags            varuint
widthFlags              u8   (bit0 = 跳转宽度 2/4；bit1 = 操作数宽度 1/2)
seed                    u32  (Opcode 随机化种子)
compression             u8   (0 = 原始载荷；1 = LZSS 压缩)
  ├─ 0：载荷原样（其后即下方 payload）
  └─ 1：payloadLength varuint + LZSS 压缩后的载荷字节
payload =
    constantCount varuint + 常量池条目
    functionCount varuint + 函数表（nameIndex/paramCount/length/localCount/
                                     codeOffset/codeLength/bodyOffset varuint，
                                     flags varuint；nameIndex 0 表示无名称）
    exceptionCount varuint + 异常表（functionId/start/end/handler varuint，kind u8）
    code 字节（剩余）
```

常量池按类型使用 1 字节标签：小整数（i32 范围且非 `-0`）用 zigzag `varuint`，
其余数字保留 f64；纯 ASCII 字符串按单字节码元存储，非 ASCII 字符串仍使用
UTF-16 码元以精确保留孤立代理项。

最终产物不写十进制 `new Uint8Array([...])`，而是写入 base64 字符串；
`createRuntime()` 同时接受 `Uint8Array` 与 base64 字符串，避免在每个函数
产物里重复内联解码器。改动只涉及容器字段编码与传输层，指令语义不变，
因此不影响 Test262 覆盖率。

操作数编码：Opcode 自身固定占 2 字节（小端）；无操作数时仅占 2 字节；
`slot`/`const`/`name`/`argc` 为 `operandWidth`
字节（1 或 2）；构造器编号（含 `NO_NAME` 哨兵）与非跳转的 `depth-index` 各分量
按其自身宽度。跳转有两种编码：

- `JUMP` / `JUMP_IF_FALSE`：绝对目标，宽度 `targetWidth`（3 或 5 字节）；
- `JUMP_SHORT` / `JUMP_IF_FALSE_SHORT`：i8 相对偏移（相对操作数结束位置，2 字节）。

稠密数组字面量由 `MAKE_ARRAY count` 一次成型：元素按求值顺序压栈，
运行时用裸数组（原型链在 `Array.prototype` 之前截断，见 §11.2.4）逐槽下标写入，
既保留 `CreateDataProperty` 语义（不触发 `Array.prototype` 上的 setter），
又省掉逐元素的索引常量与数组局部读写。含空位或展开的字面量仍走 `NEW_ARRAY` + `DEFINE_FIELD` /
迭代器追加路径，以保留真实空洞与展开语义。

静态键的纯数据属性对象字面量由 `MAKE_OBJECT count` 一次成型：key/value
成对压栈后逐对 `defineProperty`，避免为每个静态键分配临时槽；计算键、
访问器、方法、展开、`__proto__` 与需要名称推断的匿名函数值仍走原路径。
计算键与「访问器后同名数据属性」等需要 `defineProperty` 的场景改用
`DEFINE_DATA_PROPERTY`（栈上取 obj/key/value），省掉逐字段拼装描述符对象。

匿名函数 / 类方法的 name 推断由 `SET_FUNCTION_NAME` 一次完成：操作数为
预计算的名称常量（静态键直接取键名，无需运行时 String() 转换或
Symbol 检查），运行时按 SetFunctionName 语义仅在 name 缺失或 writable
为 false 时覆盖，保留用户显式定义的 name。省掉每个方法约 100 字节的
运行时名称推断 IR。

含展开元素的参数 / 数组字面量：非展开元素由 `ARRAY_PUSH`（栈上取
arr/value，以 `arr.length` 为键写入）追加，省掉每次读取 `length` 属性
与 `set-property` 往返；展开元素仍走迭代器协议。

对象解构的非计算键属性由 `GET_PROPERTY_CONST` 直接读取：对象已在栈上，
操作数为常量池索引，省掉每个属性的键临时槽与 `PUSH_CONST /
STORE_LOCAL / LOAD_LOCAL` 往返；计算键保留原路径。

编译器默认发短跳转，`build()` 做**跳转松弛**：凡是相对偏移超出 i8 的，逐级升格为
绝对长跳转，并同步平移标签、其余 fixup、异常表区间与 `bodyOffset`（机制同经典
分支松弛）。典型函数的所有跳转都落在 ±127 内，故几乎全部使用 2 字节短跳转。

编码位宽由编译器两趟确定：优先 `targetWidth=2`、`operandWidth=1`；若任一操作数
超出 u8、或跳转目标超出 u16，则逐级放宽并重建（`(2,1) → (2,2) → (4,1) → (4,2)`）。
由于典型产物槽位与常量索引都 ≪ 256，绝大多数模块使用最小的 `operandWidth=1`。

`compression = 1` 时载荷使用自研 LZSS（控制字节 + 最多 8 个“字面 / 距离-长度”
条目），仅在压缩后确实更小时采用，否则回退原始载荷；解码端按 `payloadLength`
驱动解压并校验越界引用。压缩为**可选**（`obfuscate({ compression: true })`），
因为对已开启 gzip 的链路可能反而增大（去除冗余会削弱外层字典）。

### 10.4 反汇编器

CLI 应提供开发者可用的反汇编输出：

```bash
byteveil inspect output.bvbc
```

反汇编器应显示逻辑 Opcode、常量池、函数表和跳转目标。生产输出可以删除调试信息，但项目自身的开发工具必须始终能检查逻辑字节码。

## 11. VM Runtime

### 11.1 Runtime 组成

```text
Runtime
 ├── Bytecode Decoder
 ├── Constant Pool Loader
 ├── Function Table
 ├── VM Frame Manager
 ├── Operand Stack
 ├── Local Slots
 ├── Opcode Dispatcher
 ├── Host Interop Layer
 ├── Error / Exception Bridge
 └── Optional Debug Hooks
```

### 11.1.1 可导入运行时与字节输入

运行时只维护一份实现（`runtime/vm/`，现代语法 + 类型检查 + 类化）：

- 使用方（或其构建插件）`import { createRuntime } from "byteveil/runtime"`；
  `obfuscate()` 产物**不内嵌运行时**，只引用 `createRuntime`。
- Vite / Rollup / Webpack 插件会自动在模块顶部插入该 import；也可用
  `runtime: { mode: "import" }` 让 `obfuscate()` 直接写入 import（需 `format: "module"`）。
- 运行时输入可以是 `Uint8Array` 字节码容器，也可以是产物中的 base64 字符串；
  base64 只影响传输层，解码后仍走同一容器与指令校验。
- Opcode 随机化种子写入容器头部，`createRuntime(bytes)` 自描述、无需额外参数。
- `ir/builder.ts` 产出的 `BytecodeModule.code` 与 `serialize()` 输出均为 `Uint8Array`，
  可与 `createRuntime(bytes)` 或 `createRuntime(base64)` 直接对接。
- 改写过的产物以 `/* byteveil:v1 */` 开头（`PRODUCT_MARKER`）。构建插件靠它判断
  「已处理过」，展示层靠它确认运行时段，都不再去认 `__byteveil` / `createRuntime`
  这些会因避让而变的名字；源码自带 `createRuntime` 绑定、产物没有初始化行时，
  同一位置换成 `MISSING_RUNTIME_MARKER`。

### 11.1.2 内嵌运行时：文档站与导出产物共用一份 min 产物

`runtime: { mode: "inline" }` 时产物自包含（把打包好的运行时前置进产物）。这份文本有两个
消费方，且**想要同一样东西：越小越好、不需要人读**：

1. 文档站 Playground 以 `?raw` 引入 `runtime-inline.js`，作为 `runtime.source` 传给
   `obfuscate()`；
2. 于是它同时就是用户导出产物里内嵌的那段运行时。

运行时是机器代码，用户读的是后面那段虚拟化后的业务代码；未压缩的 200 KB 文本只是
白占产物体积与文档站流量。构建口径唯一写在 `scripts/runtime-bundle.mjs`：

- **`format: "iife"` + `globalName: "__bvRuntime"`**，末尾一行
  `var createRuntime = __bvRuntime.createRuntime;` 把入口导出提成同作用域的局部变量。
  刻意不对压缩后的 `export { x as createRuntime }` 做字符串手术：标识符已被压缩，
  **导出名是唯一稳定的锚点**，而 `globalName` 对象的属性名就是入口导出的原名。
  `obfuscate()` 的包装只依赖作用域内存在 `createRuntime` 这个绑定。
- **`minify: true` + `legalComments: "none"`**：没有需要保留的许可证注释。
- 体积：200.3 KB → **87.2 KB 原始 / 18.0 KB gzip（−56%）**；`dist/runtime` 逐字节不变，
  所以热路径不受影响。

门禁（`scripts/check-runtime-strings.mjs`，`pnpm test` 里跑）除了查 opcode 名字，还做两件
事：断言内嵌产物**确实是 min 形态**（非空行 > 4 即失败），以及**与当前源码逐字节一致**
（防止文档站带着过期运行时上线）。生成物已加入 `.prettierignore`——格式化会把它还原成
多行，直接吃掉压缩收益。

展示层也随之折叠：产物头部那段压缩运行时在 Playground 里被换成几行占位代码（说明体积
与「复制 / 下载得到的仍是完整文本」），屏幕留给虚拟化后的业务代码。定位交给
`inlineRuntimeRange()`（`byteveil` 导出），它与 `obfuscate()` 共用同一份形状常量
（`inlineRuntimeOpen()` / `INLINE_RUNTIME_CLOSE`）——运行时压缩后只剩这两处固定换行
可以锚定，两边各写一份正则必然漂。变量名可能被避让成 `__bv_createRuntime1`（源码
引用了同名全局），所以定位函数只认名字部分而不认具体名字。占位实现刻意 `throw`：把折叠片段复制出去试跑，得到
的是「这是展示层折叠」的解释，而不是 `Cannot read properties of undefined`。折叠只改
显示，复制 / 下载取 `output` 原文；开关默认折叠，仅当产物真的内嵌运行时才出现。

「体积分解」标签页因此必须写明计量口径：它统计的始终是**完整产物**（内嵌运行时照样
计入那 87 KB），折叠只影响展示；未内嵌时运行时由宿主提供、不在产物里，面板脚注也要
说清，否则「关闭内嵌 → 运行时那一栏掉到几百字节」很容易被读成「运行时不要钱」。

### 11.2 VM Frame

```ts
interface VMFrame {
  functionId: number;
  ip: number;
  stackBase: number;
  operandStack: unknown[];
  locals: unknown[];
  thisValue: unknown;
  argumentsValue?: IArguments | unknown[];
  environment?: EnvironmentRecord;
  returnTo?: VMFrame;
}
```

这只是 Runtime 的概念结构。具体实现可以采用每帧独立栈，也可以采用共享 Operand Stack + `stackBase`；需要用性能测试决定，不能在未测量前预设更优实现。

#### 11.2.1 帧 / 读取器 / 环境池化的实测结论（不采用）

调用密集场景（`recursive-fib`、`deep-recursion`）里 `pushFrame` 约占 18%、操作数栈
分配约 11%、`stTakeTop` 约 12%，看起来是池化的理想目标。实测三种池化变体
（Node 26、`createExecutor` 复用执行器、交替多轮取中位数）：

| 变体 | fib | deep | closure | array-iteration |
| --- | --- | --- | --- | --- |
| 基线（每次新建） | 1226 ms | 292 ms | 335 ms | 120 ms |
| 复用帧对象 + 读取器 + 栈 | 1241 ms（+1.2%） | 301 ms（+3%） | 332 ms（−1%） | 120 ms |
| 只复用读取器 + 栈 | 1228 ms（≈0） | 299 ms（+2%） | 343 ms（≈0） | 122 ms（≈0） |
| 再复用环境记录 + Cell | 1277 ms（+4%） | 309 ms（+6%） | 342 ms（+2%） | 121 ms（≈0） |

原因是**写屏障**：被复用的对象在头几轮 GC 里晋升到老生代，之后每次写入都要付
写屏障；而 V8 的 bump 分配 + 短命对象的小回收几乎免费。帧有二十余个字段、Cell
更是每轮循环都写，越「热」的对象复用越亏。**结论：不要池化热点写入的对象**，
想降低调用开销只能减少字段数或减少指令，而不是减少分配次数。

#### 11.2.2 函数句柄构造：让 `name` / `length` 在创建时正确

`makeFunction` 原先在每个句柄末尾做两次 `Object.defineProperty`（`length`、`name`）。
两者都是**不可写**的自有属性，重定义会走 V8 的慢路径，并把函数对象的 map 推成字典
模式，此后每个字段写入（`functionId` / `environment` / `home` / `brand`…）都变贵。
同一份 dist 打补丁交替测量（`makeAccumulators(50)` × 5000 轮，Node 26、复用执行器）：

| 变体 | closure-capture |
| --- | ---: |
| 基线（两次 defineProperty） | 814 ms |
| 只去掉 `length` | 780 ms（−4%） |
| 只去掉 `name` | 770 ms（−5%） |
| 两个都去掉 | 571 ms（−30%） |

非线性：只去掉一个仍在做一次重定义，字典模式照样发生，只是少付一次；**必须两个都省**。

做法是用**计算键定义属性**，让引擎在属性定义时按属性名做 `SetFunctionName`、按形参
个数写 `length`；方法简写还天然没有 `[[Construct]]` 与自有 `prototype`：

```ts
const METHOD_WRAPPERS: readonly WrapperFactory[] = [
  (n, i) => ({ [n]() { return i(this, arguments, undefined); } })[n], // 0 参
  (n, i) => ({ [n](_a) { return i(this, arguments, undefined); } })[n], // 1 参
  // …
];
```

- 形参个数 0–4 查表；>4 时只补一次 `length`（`name` 已天然正确），仍不会落到两次重定义。
- 包装器的形参表**只为 `length` 服务**：实参始终整包 `arguments` 转发，多传的参数不丢。
- 描述符与原生逐位一致（`writable: false, enumerable: false, configurable: true`），
  由 `test/function-handle-shape.test.ts` 对十种函数形态做差分（含 6 参回落、计算键名、
  空名、生成器自有 `prototype`、`bind` 后 `length` 递减）。
- 顺带把四个 flags 标记改为一次 `flags` 读取后按位判断（原来每个分支都重新查
  `module.functions` 并调用 `isGenerator` / `isAsync`，最多 6 次调用），并删掉两个
  从未被读取的重复字段（`__functionId` / `__environment`）。

结果：`closure-capture` 770 → 614 ms（−20%），其余十一个场景无回退；`object-property-access`
（14.9 → 9.0 ms）、`conditional-branch`（10.9 → 8.0 ms）、`recursive-fib`（2179 → 2021 ms）
也小幅下降——所有句柄现在共享稳定的 map，`callee.functionId` / `callee.brand`
这类字段读取不再落到慢对象上。

#### 11.2.3 实参数组：小参数个数用字面量取，惰性拷贝不划算

每次 `CALL` 都要把实参从操作数栈搬到一个数组里（帧要按位置填参数槽，`arguments` /
rest 也要它）。原先的实现是 `new Array(n)` + `Object.setPrototypeOf(null)` + 逐槽写入：
`new Array(n)` 是 HOLEY，零原型只用来避免逐槽写入时沿原型链撞上 `Array.prototype`
上的数字 setter（Test262 有这类用例）。

改为**参数个数 ≤ 4 时按个数写数组字面量**：字面量的索引由引擎按 `CreateDataProperty`
安装，不经过 `[[Set]]`，因此既不需要零原型、又能保持 PACKED 元素。实测
`closure-capture` 5000 轮：622 → 528 ms（−15%），其余场景无回退。

顺带验证了「**惰性拷贝**」（`CALL` 只把 `栈 + 起始下标` 交给帧，等函数真读
`arguments` 才落成数组）的上限：给 dist 打补丁跳过整个数组构造后只再快约 1%
（528 → 532 ms，噪声内）。也就是说小数组分配本身已接近免费，为它增加两个帧字段
和一个取值辅助函数不划算——**不采用**。

同样的道理，`MAKE_CLOSURE` 里 `funcEnvByFid[fid] = frame.environment` 原先每个闭包
创建都写一次数字键，而这个表只服务模块入口函数（`fid 0`）的按名字全局解析
（`nameToFunc` 只注册入口函数）。改为 `fid === 0` 才写：`closure-capture`
528 → 503 ms（−5%）。

两项合计，`bench-suite` 的 `closure-capture` 614 → 496 ms（−19%）、`recursive-fib`
2021 → 1687 ms、`deep-recursion` 353 → 300 ms，基准总计 5089 → 4486 ms；其余场景在
噪声内（本机单次运行抖动约 ±10%，基线取两轮里更好的一轮）。

#### 11.2.4 零原型数组的代价：元素退化成字典模式

操作数栈、槽位数组（cells）、帧数组原本都用 `Object.setPrototypeOf([], null)`
切断原型链——目的是让下标写入不会沿原型链撞上用户装在 `Array.prototype` 上的只读
数字属性（Test262 `expressions/array/11.1.4_4-5-1.js` 等）。

问题在 V8 的实现：把数组的原型改成非 `Array.prototype` 时，元素会被**规范化成字典
模式**（`NormalizeElements`），此后每次下标读写都走哈希表。实测单次下标写入
2 ns → 17 ns，而操作数栈与 cells 都是**每帧新建、每次压栈/填参都写**的对象，
代价直接落在每次函数调用上：

| 变体（fib(12) × 3000，复用执行器） | 耗时 |
| --- | ---: |
| 零原型栈 + 零原型 cells | 985 ms |
| 裸数组栈 + 零原型 cells | 510 ms |
| 裸数组栈 + 裸数组 cells | 322 ms |

修法是把「截断原型链」放在**原型对象**上而不是数组实例上：`class BareArray extends
Array`，再把 `BareArray.prototype` 的原型设为 `null`。实例的元素保持 PACKED/HOLEY
快速模式，原型链上依旧没有任何数字属性（也不会继承数组方法），语义与原零原型数组
等价。注意两点：

- 不继承数组方法 → 调用点只能按下标与 `length` 用（原本就是这样）。
- `Array.prototype.slice.call(bare)` 会按 `ArraySpeciesCreate` 用 `constructor`
  上的 `@@species` 建结果，默认会返回一个「没有数组方法」的裸数组
  （`toIterableArgs(...).slice()` 直接炸）。给 `BareArray` 定义一个指向 `Array` 的
  `Symbol.species` 数据属性即可。

`bench-suite`：`recursive-fib` 1687 → 673 ms（**2.5×**）、`deep-recursion`
300 → 128 ms（2.3×）、`closure-capture` 496 → 343 ms、`conditional-branch`
7.7 → 4.2 ms、`logical-ops` 10.3 → 5.2 ms、`array-sum` 57 → 52 ms；总计
`slowdown` 10.87× → 6.77×。

#### 11.2.5 CALL / RETURN 必须内联在主循环里

`OP_HANDLERS` 是一个按 Opcode 索引的处理器表，兜底分支写成 `handler(vm)`——**一个
调用点服务一百来个处理器**，对 V8 是完全多态的间接调用，永远不可能被内联；每次
调用前还要把 `vm.frame` / `vm.r` / `vm.frames` / `vm.returnValue` 写回一次。

`CALL` 与 `RETURN` 在递归场景里占指令数的一半以上，把这两个 case 搬进主 switch
（并从表里删除对应条目，`scripts/check-dispatch.mjs` 守护「不重复登记」）后：

| 场景（单进程、min of 3） | 内联前 | 内联后 |
| --- | ---: | ---: |
| `recursive-fib` fib(12) × 3000 | 318–334 ms | **298–316 ms** |
| `deep-recursion` countdown(80) × 8000 | 164–184 ms | **149–168 ms** |
| 其余场景 | — | 噪声内（`matMul` 219–224 → 220–223） |

内联的 case 与处理器体逐行同源，唯一差异是 `ctx.frame` → 局部 `frame`、
`return "return"` → `vm.returnValue = …; return true`。**注意**：把大函数搬进
`step` 会让它更大，Maglev 的累计内联预算（`--max-maglev-inlined-bytecode-size-cumulative`
= 920 字节）更容易被耗尽，所以只搬真正热的指令，并且必须逐个场景实测。

#### 11.2.6 属性读取用键控读取，不要绕 `Reflect.get`

`GET_PROPERTY` / `GET_PROPERTY_CONST` / 融合读取原本都写成
`Reflect.get(Object(base), key, base)`——语义上刻意保留「receiver 是原始值」这一点，
写法没错，但 `Reflect.get` 是通用内建调用，V8 优化不出单态键控读取。

规范里非对象基对象先 `ToObject`，再以**原始值**为 receiver 取属性，这**就是**
`base[key]` 的语义，逐位等价。改成 `base[key]` 后：

| 场景（单进程、min of 3） | 改前 | 改后 |
| --- | ---: | ---: |
| `array-sum`（`s += arr[i]`，每轮一次）20000 轮 | 209–215 ms | **125–137 ms（−38%）** |
| `object-property-access` 30 万轮 | 428–430 ms | **386–416 ms** |
| `closure-capture` 8000 轮 | 479–538 ms | **434–452 ms** |

`SET_PROPERTY` 不能这样改：`Reflect.set` 返回布尔值用于严格模式判定，而赋值表达式在
不可写属性上直接抛 TypeError，两者语义不同。

#### 11.2.7 已证伪：把操作数解码摊进主循环

`readU8` 在整体剖析里占 10.8%（`step` 之外最大的一项），因为它始终是**真调用**：
`step` 太大，Maglev 的累计内联预算轮不到它。于是"把 `pos` 提到局部变量、直接
`code[pos++]`"看起来很有吸引力。上限实验（给 dist 打补丁去掉边界检查，从而让小函数
可被内联）给出的是：

| 场景 | 收益 |
| --- | --- |
| `array-sum` / `nested-loop` | −10% |
| `arithmetic-sum` / `string-concat` / 递归场景 | 噪声内 |

也就是说要在两百多个 call site 上引入局部 `pos` 与「每个边界都要写回」的不变量，
才换来循环类场景 ~10%、整体 ~3%。风险（生成器暂停点、异常表按 `pc-1` 查找、
处理器读写 `r.pos`）与收益不成比例，**不采用**。同时证伪的还有两个便宜的变体：

- `readOperand` 直读（省掉一次嵌套调用）：**变慢**，函数变大后彻底失去内联机会。
- 操作数栈预分配容量 16（`new BareArray(16)`）：**变慢 ~8%**，HOLEY 数组的空洞
  反而让写入更贵。

#### 11.2.8 顶层调用的固定开销：一次 `call` 曾付 1.7 µs

「全场景聚合」的剖析里 `step` 占 42%、GC 13%，看起来主循环是唯一瓶颈。但聚合被
长循环场景主导，掩盖了另一件事：**一次顶层调用（`RuntimeHandle.call`）的固定开销**。
对 `function f(n) { return n > 10 ? n * 2 : n + 1; }` 跑 20 万轮后单列剖析：

| 项 | 占比 | 说明 |
| --- | ---: | --- |
| GC | 26.4% | 每次调用 6–8 个分配 |
| `createExecState` | 16.6% | 执行状态对象 + 特性上下文（含闭包与一对访问器） |
| `CTOR_WRAPPERS` | 11.2% | 每次调用都 `makeFunction` 建 callee 句柄 |
| `step` | 6.8% | 真正的解释执行（函数体只有 3 条指令） |
| `pushFrame` | 6.1% | 帧 / cells / reader / 栈 |
| `runSync` + `call` | 5.1% | 入口转发 |

三处改动（都不是主循环）：

1. **`copyArgs` 小参数走数组字面量**。原先一律 `Object.defineProperty(out, "0", …)`
   逐槽建索引（为了不被 `Object.prototype` 上的数字 setter 拦截），单次复制约 150 ns。
   ≤4 个实参改用数组字面量——索引由引擎按 CreateDataProperty 安装，同样不经
   `[[Set]]`，语义完全等价（与 `stTakeTop` 同一套处理）。
2. **顶层 callee 句柄按 fid 缓存**（`Runtime.getTopHandle`）。每次调用都
   `makeFunction` 等于白建一个带闭包和 6 次属性写的函数对象；顶层句柄没有
   环境 / home / brand，语义上「同一函数对象」也正是规范要的身份
   （`arguments.callee` 上的用户标记必须跨调用可见，见 `test/top-level-call.test.ts`）。
   缓存容器**必须是裸数组**：普通数组的下标写入会沿原型链查 `Object.prototype`
   的数字 setter，这个新回归用例第一次跑就抓到了。
3. **`featureCtx` 惰性创建**。它带一个 `suspend` 闭包与一对 `resumeState` 访问器，
   而绝大多数同步执行根本不触碰特性 Opcode。改到首次分发到特性 / 恢复钩子时才建。
   热路径必须写成 `vm.featureCtx ?? createFeatureCtx(vm)` 而**不是** `featureCtxOf(vm)`：
   把「是否已创建」的判断关进函数里调用，会让 for-of 场景稳定慢 15%
   （`ITERATOR_NEXT` 每步都走这条分支），改成 `??` 后回到原水平。

顺带删掉 `Runtime.funcEnvByFid`：上一轮把写入限制成「只对 fid 0 写」，而唯一的读取点
（`LOAD_GLOBAL` 命中 `nameToFunc`）只对 `fid !== 0` 读，于是它成了纯死状态——每次
闭包创建多一次条件判断与一次数字键写入。删除后行为不变（`fid 0` 本来就取 `undefined`）。

单场景微基准（`createExecutor` 复用、20 万轮、ns/次）：

| 场景 | 改前 | 改后 |
| --- | ---: | ---: |
| `object-property-access` | 1607 | **527** |
| `conditional-branch` | 1827 | **552** |
| `logical-ops` | 1813 | **385** |
| `closure-capture`（100 次调用/轮） | 3391 | **1309** |
| `deep-recursion`（21 层/轮） | 7065 | **4821** |
| `recursive-fib` fib(12) | 143206 | **106303** |

bench-suite 单场景 min-of-5（两轮交替、旧/新 dist 各起进程）：

| 场景 | 改前 | 改后 |
| --- | ---: | ---: |
| `string-concat` | 238–243 ms | **170–198 ms** |
| `recursive-fib` | 724–799 ms | **584–587 ms** |
| `closure-capture` | 154–155 ms | **115–117 ms** |
| `array-sum` | 28.7–30.6 ms | **24.7–24.8 ms** |
| `countdown(80)` | 27.6–28.2 ms | **24.9–25.0 ms** |
| `nested-loop` / `array-iteration` | — | 持平（噪声内） |

教训：**聚合剖析会系统性低估「每次调用都付一次」的固定成本**。短函数场景里近一半
时间在 `createExecState` / 句柄构造 / 实参复制上，而这三者都不在 `step` 里。要发现
它们只能按场景单独剖析，而不是看全场景聚合。

#### 11.2.9 生成器暂停改为显式指令（附三条证伪与一条测量教训）

上一轮把「`stPush` 未内联（5.5%）」与「帧的五件分配」列为下一步。先验证前者：

- **`stPush` / `stPop` / `readU8` 早已被内联**。`node --trace-turbo-inlining` 的输出里
  三者都有 `Inlining … into … <SharedFunctionInfo step>`。它们的 5.5% / 4.9% 是写入与
  边界检查本身，不是调用开销，**手工展开调用点没有收益**。
- **给帧加 `cells` 字段（`frame.cells[slot]` 取代 `frame.environment.cells[slot]`，
  共 113 处）在噪声内**。少一次属性加载的钱正好等于多一个帧字段的钱；四轮交替
  A/B 里 fib / countdown / closure 各有胜负（−4% ~ +4%），matMul / arrsum 持平。
- **Cell 单态化是负收益**。`pushFrame` 建 `{value, initialized}`、`REFRESH_BINDING`
  建 5 字段对象，同一 `cell.value` 看到两种 map；统一成 5 字段后反而略慢——每槽
  多 3 次字段写，比多态访问的代价更高（fib / countdown / closure 一致偏慢 1–3%）。

真正落地的是**生成器暂停的表示**。原先「创建生成器对象时只跑 prologue」靠帧上的
`pauseAt` 偏移实现：`pushFrame` 之后由外部赋 `frames[0].pauseAt = codeOffset +
bodyOffset`，主循环**每一轮**都要比较 `frame.pauseAt !== undefined && r.pos ===
frame.pauseAt`。两个问题：

1. 主循环每步多一次字段加载 + 比较（同步函数永远为 `undefined`）。
2. 帧对象出现**两种 shape**：普通帧没有 `pauseAt`，生成器首帧有一个外部追加的字段。

改为编译器在 `prologue-end` 处发射一条 `PAUSE`（逻辑编号 80，形状 `none`），
运行时在 case 里直接 `return false` 挂起。`bodyOffset` 同时改为「PAUSE 之后」的偏移；
`pauseAt` 字段、两处外部赋值、主循环的比较一并删除。

性能上**没有测出稳定收益**（独立进程、新旧 dist 交替各 3 轮）：`nested-loop` 759.9 →
709.0 ms、`recursive-fib` 700.8 → 684.0 ms、`closure-capture` 262.0 → 260.5 ms、
总计 3052.6 → 3096.7 ms，全在抖动范围内。保留它的理由是结构：暂停语义由指令表达
（不再依赖「运行时按偏移猜」），帧少一个可选字段，生成器创建路径少两次外部赋值。

**测量教训（重要）**：一开始用「同一进程 import 两份 dist、交替跑」想抵消时间漂移，
得到 `matMul` **−18%** 的一致结论（换顺序复测也一样）。但把 dist 真正换进
`packages/core/dist`、用独立进程跑 bench-suite，差异只剩 −7% 且仍在噪声内——两个
解释器实现共处一个进程会互相干扰 IC 状态与优化预算，**同进程双实现 A/B 不可信**。
小幅改动只能这样判：独立进程 + 每轮多次采样 + 取 min，并重复多轮看方向是否一致。

#### 11.2.10 编译期「环境逃逸」分析位（为帧表示改造铺路）

帧表示改造（省掉 `EnvironmentRecord` / 每槽 `Cell`）的前提是：**本帧环境不会被闭包
持有**。这必须由编译器给出，运行时无法自行判断。于是新增两个分析位，写在
`FunctionIR` 上，其中「体内是否创建嵌套函数」另编码进函数表 `flags` 位 128：

| 位 / 字段 | 含义 | 判定 |
|---|---|---|
| `hasNestedFunction` / flags 128 | 本函数体内创建了任何函数对象 | `analyzed.children.length > 0` |
| `capturesOuter` | 本函数读 / 写祖先函数的绑定 | `references` 中 `depth > 0`，或参数 / 解构模式里的外层赋值目标 |

`children` 此前只在普通嵌套函数（函数声明 / 表达式 / 对象方法）的调用点手动 push，
**类方法、访问器、构造器、静态块没有登记**——它们同样是在函数体内创建的闭包。本轮把
登记集中到 `analyzeFunction` 内部（`parent?.analyzed.children.push(analyzed)`），
删掉三个调用点的重复 push，语义变为「全部直接子函数」。

判定是**保守**的：只要体内出现任何函数创建点就置位，不区分闭包是否真的引用了本帧
绑定。这是刻意的——`MAKE_CLOSURE` 捕获的是当前环境对象本身，哪怕闭包不读任何本地
变量，环境对象也已经被持有，不能再换成扁平表示。

函数表 `flags` 现在是 u16 语义（v17 起按 varuint 序列化），已占用位为：
1 async / 2 strict / 4 generator / 8 arrow / 16 derived / 32 nfe /
64 mappedArguments / 128 hasNestedFunction / 256 constGuardFree /
512 tdzGuardFree / 1024 flatEnvironment / 2048 captureFreeNested /
4096 directRootName / 8192 argumentsReadOnly。
`capturesOuter` 只留在 IR 层（运行时不读）。

`argumentsReadOnly`（位 8192）表示非严格、未映射、未被闭包捕获，且所有
`arguments` 引用都是只读属性访问（不逃逸、不写入、不作为方法调用的 `this`）。
成立时运行时用对象字面量一次性构造轻量等价对象，跳过逐项 `defineProperty`；
属性描述符与可枚举性不可能被观察到。其余场景仍走优化后的纯 JS 回退对象，
脚本 / IIFE 产物还可由静态非严格工厂拿到宿主原生 arguments。全程不依赖
`eval` / `new Function` 或 Node.js / 浏览器 API。

#### 11.2.11 循环回边融合（inc-cmp）与「case 布局」代价

循环体已经压得很紧：`s += arr[i]` 是 `accum-local-index-local`，`i < arr.length`
是 `cmp-local-prop-const`，只剩回边是**两条**指令——块末 `inc-local` + 跳回循环头
再执行比较。两者的 IR 形状固定：

```
B1: cmp-local-prop-const i < arr.length → 假跳 B4   (循环头)
B2: accum-local-index-local s += arr[i]            (循环体)
B3: inc-local i; jump B1                            (回边)
```

自增与比较之间没有任何可观察点（自增不做栈操作、比较只读），可以合并成一条
`inc-cmp-*`：先自增（TDZ / 常量 / NFE 名称绑定检查与 `INCREMENT_LOCAL` 逐字一致），
再读属性比较。新增 8 条 opcode：属性版 `<` / `<=` 与本地版 `<` / `<=`，各分
短跳 / 长跳。融合后回边每轮少一次分发，比较次数、属性读取次数完全不变——这是
**指令数削减，不是提升**，所以没有 LICM 那类语义风险（`arr.length` 可能被
getter / Proxy 拦截、循环体内可能改上界，提升就会改变可观察行为）。

**第一版是负收益，原因在 case 的位置。** 最初把新 case 追加在 switch 末尾
（`PAUSE` 旁边），`array-sum` 从 24–25 ms 变成 28.5 / 31.2 ms。这不是指令本身
的问题：把 4 个 case 移到 `INCREMENT_LOCAL`(137) 附近后，同一个 dist 6 轮独立测量
一致更快（24.17 → 22.38 ms，−7.4%）。V8 对大型 switch 的布局敏感，新增分支
落在热指令区的哪一侧会改变生成的跳转链与代码局部性——上一轮 `PAUSE` 也踩过一次。
**结论：新增 opcode 的 case 必须贴着同类热指令放，且必须用「独立进程 + min-of-N
+ 多轮看方向」验证**，单轮 bench 的 ±10% 抖动会把布局代价误判成指令设计问题。

收益（独立进程、每场景 7 轮取 min、新旧 dist 交替）：

| 场景 | 融合前 | 融合后 |
|---|---:|---:|
| `arithmetic-sum`（`i < n`，本地版） | 119.4–120.3 ms | 106.0–106.9 ms（−11%） |
| `nested-loop`（两层本地版） | 169.6–170.4 ms | 161.2–162.5 ms（−5%） |
| `array-sum`（属性版） | 98.9–101.6 ms | 92.8–94.8 ms（−7%） |

倒序循环（`i > 0; i--`）暂不融合：需要 `delta = -1` 的指令族，而基准里没有这种
形状，按需再加。

#### 11.2.12 用 flags 128 做「惰性环境」：净零，回退（附下一步的合并方案）

分析位落地后先试了最保守的用法：**帧入栈时不分配 EnvironmentRecord**，只有
`flags & 128`（体内创建了嵌套函数）的帧立即建出，其余帧等到合成捕获点
（`using` 的 dispose、类 / 方法句柄、箭头 home、模块级函数按名解析）才由
`ensureEnvironment` 补建。`load-local` / `store-local` 改走 `frame.cells`，
up-scope 解析从「创建闭包时捕获的环境」出发。

这一版**必须**在帧上多一个 `captured` 字段（up-scope 的起点）。实测四种场景
（独立进程、7 轮取 min、新旧 dist 交替）：

| 场景 | 变化 |
|---|---|
| `closure-capture`（每轮 100 个闭包调用帧） | **−6%**（42.97 → 40.03 ms） |
| `recursive-fib` | 打平（195.6–212.6 → 198.0–206.9 ms） |
| 短函数顶层调用 | 打平 |
| 深度递归 `countdown(80)` | **+4%**（47.4–48.6 → 49.1–50.8 ms） |
| `nested-loop` | 打平 |

省下的是一次对象分配，付出的是帧上多一个字段（19 → 20 个字段，帧对象更大、
复制与 GC 压力上升）。这与 §11.2.1 的结论一致：**帧已经大到「加字段换少一次
分配」正好打平**。净收益为零，已回退。

不能简单地用 `frame.callee.environment` 顶替 `captured`：构造函数帧的
`captured` 是类元数据里的 `ctorEnv`，与构造器句柄的 `environment` 并不总是
同一个值（`buildClass` / `super()` 两条路径分开传），换掉会改变私有名与
super 的环境链。

**下一步的正确形态是把两个对象合成一个**，而不是「省一个、加一个字段」：

```ts
// 环境记录本身就是绑定槽位数组：元素即 Cell，parent 挂在数组上。
class EnvironmentRecord extends BareArray<Cell> {
  parent?: EnvironmentRecord;
}
```

这样每帧只有一次分配（数组 + `parent` 一个命名属性），帧**不多任何字段**，
`a[i]` 依旧走 PACKED 元素、不经 `[[Set]]`（原型链仍在 `BareArray.prototype`
处截断），`REFRESH_BINDING` 直接换整个数组对象。代价是 113 处
`frame.environment.cells[x]` 变成 `frame.environment[x]`，属于纯机械改动。
按 `closure-capture` 的 −6% 推算，这一形态应能保住收益而不付 `countdown`
的 +4%；未在本轮实施，留作下一步。

> 后续：已按「元素合一」的思路落地，但**父指针不能做命名属性**，否则省下的
> 那次分配正好被它吃掉。见 §11.2.13。

#### 11.2.13 环境记录即槽位数组（已落地）：父指针必须放进元素里

按 §11.2.12 的方案把「环境对象 + 内部 cells 数组」合成一个对象。最终形态是：

```ts
class EnvironmentRecord extends BareArray<Cell> {
  constructor(parent: EnvironmentRecord | undefined, localCount: number) {
    super(localCount + 1); // 末尾多留一格
    (this as Cell[])[localCount] = parent as unknown as Cell;
  }
}
```

即**槽位是 `0 … localCount-1`，词法外层存在末尾那一格元素里**，由 `envParent()`
读回。`REFRESH_BINDING` 建同长新数组、整段复制（父指针随复制带走），
`pushFrame` 一次 `new EnvironmentRecord(captured, localCount)` 完成分配与父指针安装；
帧字段一个不加（这正是它比 §11.2.12 的惰性方案强的地方：不需要 `captured`）。

**为什么父指针不能做命名属性**（三种形态的分配微基准，3e6 次 / 5 采样取 min）：

| 形态 | 耗时 | 备注 |
|---|---|---|
| 纯裸数组（无父指针） | 22.6 ms | 下界 = 一次分配 |
| 派生类 + 命名属性 `env.parent` | 29.0 ms | 与旧实现打平 |
| 裸数组 + 事后挂 `parent`（工厂） | 48.8 ms | 每次挂属性都走一次数组的 map transition |
| 旧实现：对象字面量 + 内部裸数组 | 28.6–29.3 ms | 两次分配，但对象字面量的槽位是 in-object |

数组实例挂命名属性要**单独分配一份 PropertyArray**，正好吃掉「少一次对象分配」
省下的那 ~2 ns/帧；工厂形态更差（每次挂属性触发一次 map transition），在
`closure-capture` 上比派生类版还慢 2–4%。放进元素则复用已有的元素存储，构造与
访问都不额外付钱，槽位下标仍是编译期常量。

**实测**（独立进程、每轮 7 采样、新旧 dist 交替、四块时间窗取方向）：

| 场景 | 旧 | 新 | 变化 |
|---|---|---|---|
| `array-sum` | 23.4–24.4 ms | 23.0–23.7 ms | −2~3%（四块一致） |
| `nested-loop` | 663–670 ms | 657–661 ms | −1~2%（四块一致） |
| `deep-recursion` | 130–133 ms | 126–130 ms | −1~4%（四块一致） |
| `recursive-fib` | 260–282 ms | 255–288 ms | 噪声带内（单块曾 +3%，另一块 −3%） |
| `closure-capture` | 179–190 ms | 185–197 ms | 噪声带内（±4% 反复翻面） |
| `short-call` | 26–37 ms | 24–39 ms | 噪声带内 |

合计（六场景中位数之和）1339 → 1306 ms，**−2.5%**。

**结论**：收益来自「每次绑定读取少一次字段加载」（`env[i]` 代替
`env.cells[i]`），**不是**来自分配——分配成本与旧实现打平。这解释了为什么
循环密集场景一致变快、调用密集场景打平：前者每次调用要读几十次局部变量，
后者每帧只读几次，省下的加载盖不过测量噪声。

**方法论补充**：同一份 dist 换个时间窗重测就能漂 3%（`recursive-fib` 在两块里
一次 −3%、一次 +3%），所以 ≤3% 的改动**不能**用单块结论定案，必须多块重复看
方向。这条比 §11.2.9 的「同进程双实现不可信」更早犯：先做对交替，还不够，
得跨块重复。

#### 11.2.14 循环步超级指令与 BITWISE_CHAIN 计划编译（已落地）

在已有 `ACCUM_INDEX_LOOP_STEP` 的思路上补齐本地循环的两块 / 三块融合，并
把位运算链的「二次解释器」换成一次性编译的专用函数：

1. **`ACCUM_LOCAL_LOOP_STEP` / `ACCUM_MUL_LOCAL_LOOP_STEP`（397–400）**：
   把块末 `accum-local`（`+`）或 `accum-local-mul`（`*`）与回边
   `inc-cmp-local`（`<`）合并；兼容「单指令循环体 + 单前驱 latch 块」和
   「同块 `accum; inc-cmp-local` + 自回跳（do-while）」两种 CFG 形状。
   检查顺序与展开逐项一致：读槽 TDZ → 算术（可能触发用户 `valueOf`）→
   accTarget 写保护 → 重读索引槽自增 → 读索引和上界比较跳转。
   独立进程、Node 26、min-of-3：`arithmetic-sum` 86.0 → 64.0 ms、
   `nested-loop` 245.7 → 175.2 ms、`do-while-sum` 18.2 → 13.6 ms。
2. **`BITWISE_CHAIN` 计划编译**：原先 `OP_HANDLERS[334]` 每轮在嵌套 switch 里
   逐条解释约 20 个微操作并反复读写 `frame.stack`，占 `bitwise-ops` 自耗时的
   43.3%。首次执行时把三元组微操作序列编译成一段直线 JS 函数（用少量局部
   变量保存栈值、按 Cell / 平坦帧各生成一条分支，异常辅助函数以参数注入），
   缓存到 `Runtime.bitwisePlans`。生成代码统一用空格拼接语句，避免 esbuild
   把 `\n` 折叠成字面换行而破坏单行内嵌运行时门禁。
   `bitwise-ops` 189.0 → 50.4 ms（**3.75×**，慢率 80× → 19×）。
3. **`ACCUM_LOCAL_CONST_LOOP_STEP`（401–402）与
   `PLAIN_ADD_LOCAL_TO_ACC_AND_STORE`（403）**：常量上界的
   `accum-local` + `inc-local` + `cmp-local-const` 三块合成一条循环步指令；
   平坦帧累加补上无保护别名。`nullish-coalescing` 14.9 → 7.1 ms。
   `check-runtime-strings` 与 Test262 17006/17006 无回退。

> 帧表示的结构性改造（合并 `BytecodeReader` / 减字段）未在本轮实施：§11.2.1、
> §11.2.12 与 §11.2.13 的历史实测表明其收益上限约 2–3%，而改动面覆盖百余处
> 读取器引用，风险与收益不成比例。

### 11.3 解释器骨架
以下为简化示意，省略了函数帧、跳转、异常和输入验证：

```ts
function execute(code: Uint8Array, constants: unknown[]): unknown {
  const stack: unknown[] = [];
  let ip = 0;

  while (ip < code.length) {
    const opcode = code[ip++];

    switch (opcode) {
      case 0x01: { // PUSH_CONST（演示用固定编码）
        const index = code[ip++];
        if (index >= constants.length) {
          throw new Error("Invalid constant index");
        }
        stack.push(constants[index]);
        break;
      }

      case 0x02: { // ADD
        if (stack.length < 2) {
          throw new Error("VM stack underflow");
        }
        const right = stack.pop();
        const left = stack.pop();
        // 利用宿主 JS 运算符保持受支持的 JavaScript + 语义。
        stack.push((left as any) + (right as any));
        break;
      }

      case 0x03: { // RETURN
        return stack.pop();
      }

      default:
        throw new Error(`Unknown opcode: ${opcode}`);
    }
  }

  return undefined;
}
```

真实 Runtime 应把字节码读取封装成带边界检查的 Reader，禁止每个 Opcode 分支各自随意读取数组索引。

### 11.4 Opcode Dispatcher

首版使用 `switch` 分发，原因是简单、易测试、容易审查。后续可以把不同 Dispatcher 作为可选 Runtime 模板，例如拆分处理块或改变分发形态，但应通过基准测试观察体积和速度，不应假设某种形态天然更难逆向或更快。

**热路径的事实（实测，非推测）**：

- 每条指令的解释成本约 16 ns（`sum(1000)` × 8000 次调用，约 8080 万条指令）。
  `step()` 自身占 63%，字节读取器（`readU8` / `readOperand`）合计约 16%，
  `resolveCell` 约 3%。
- 把「已经登记在 `OP_HANDLERS` 表里」的热门 opcode（`LOAD_LOCAL_PAIR`、`GET_PROPERTY_CONST`、
  常量算术、比较、`TO_NUMERIC` 等 27 个）搬进主循环 `switch` —— **实测慢了 5–8%**。
  表驱动的间接调用并不像预想的那样昂贵，而 `switch` 变大后指令缓存与跳转表密度
  反而变差。因此「内联越多越快」不成立，热 opcode 的归属由基准决定，不由直觉决定。
- 真正贵的是**语义上不必要的指令**，而不是分发方式。删掉一条本不该发射的
  `REFRESH_BINDING`，等于同时省掉一次分发、一次 cells 数组复制和一次 Cell 分配，
  收益是 25% 的执行时间——这类改动优先级永远高于调度器微调。
- 顺着同一思路做的几条融合：`INCREMENT_LOCAL` / `DECREMENT_LOCAL`（`for` 的更新表达式，
  4 条指令 8 字节 → 1 条 2 字节）、`CMP_*_LOCALS`（循环条件，3 条指令 6 字节 →
  1 条 4 字节）与 `*_ACCUM_LOCAL`（`s += i`，2 条指令 8 字节 → 1 条 5 字节）。
  `sum(1000)` × 5000 次的 `arithmetic-sum` 场景，累计融合后减速比从 155× 降到
  ~120×；`sum` 的函数体从 218 B 降到 202 B，单次循环体的分发次数从 10 降到 4。
  **省一条指令的分发，比换一种分发方式更值钱。**

### 11.5 宿主互操作

VM 不应该重新实现 DOM、Fetch、Console、Node.js API 等宿主能力。它需要按规则访问宿主对象：

- 全局标识符解析。
- 属性读取与写入。
- 普通函数调用。
- 构造调用（支持阶段）。
- 错误和值在 VM 与宿主之间传递。

示例：

```js
console.log("hello");
```

可以转换成概念指令：

```text
LOAD_GLOBAL   "console"
DUP
GET_PROPERTY      "log"
PUSH_CONST    "hello"
CALL_METHOD   argc=1
```

这里的 `CALL_METHOD` 必须携带原始接收者作为 `thisArg`。不能只取出 `console.log` 后再作为普通函数无接收者调用。

### 11.6 Promise 与异步能力

把 Promise 当作普通宿主对象值传递，**不等于**支持 `async / await`。完整的 `await` 语义需要 VM 可暂停执行、保存 continuation、在 Promise settle 后恢复，并正确处理异常传播和微任务顺序。

当前实现通过生成器式挂起/恢复与任务调度器支持 `async / await`；能力判定仍以支持矩阵和差分测试为准，不能因“Runtime 能调用 Promise”就视为支持。

## 12. 混淆与多态字节码

### 12.1 分层实施

推荐按以下顺序逐步加入：

1. 逻辑 Opcode 与物理 Opcode 分离。
2. 每次构建生成独立 Opcode 映射。
3. 操作数编码与常量池布局变化。
4. 字节码分块和布局扰动。
5. 安全可证明的指令融合。
6. 多种 Dispatcher 模板。
7. 有明确收益证据后，再研究更复杂的控制流变换。

### 12.2 每次构建的变体

构建期可以使用随机种子生成物理 Opcode 映射：

```text
Build A:
  logical LOAD_LOCAL → physical 0x17
  logical ADD        → physical 0xA2
  logical RETURN     → physical 0x05

Build B:
  logical LOAD_LOCAL → physical 0xC1
  logical ADD        → physical 0x28
  logical RETURN     → physical 0xE4
```

这仅用于说明映射变化。真正实现时，编译器、序列化器和 Runtime 必须共享同一份构建配置，确保解码映射一致。

### 12.3 变换约束

- 混淆变换必须保持逻辑字节码语义。
- 每个 Pass 都应有输入/输出验证器。
- 为相同种子提供可复现构建能力，方便回归问题定位。
- 随机种子不能被当成加密密钥。
- 不应把 Base64、XOR 或简单字符串切分宣传为加密。
- 生产构建可以移除反汇编元数据，但开发构建必须保留诊断能力。

### 12.4 Runtime 裁剪

运行时按“核心解释器 + 可选特性处理器”组合：

- 核心解释器的 switch 只内联“几乎所有产物都会用到”的 Opcode；
- 其余 Opcode 交给模块化的 **特性处理器**：核心 switch 的 `default` 分支查表
  `featureHandlers[opcode]`，命中则由处理器执行，未命中才报“invalid opcode”。
  核心 Opcode 不产生额外查表开销。

处理器按代码组织拆成几个模块：`classes`（`class` / 私有成员）、`iterators`
（展开 / 解构 / `for-of`）、`methods`（方法 / 访问器 / `super` 写入）、
`delegation`（`yield*`）与 `resources`（`using`）。**运行时启动时一次性装配全部模块**，
不再按产物用到的 Opcode 组合子集——原先的 `features.ts` / `FEATURE_OWNERS` /
`collectRuntimeFeatures` 契约要求编译器、插件、CLI 同步维护，漏登记一项就会让产物
在用户机器上因 invalid opcode 失败。能力判定以能否成功降级到 IR/字节码为准。

`obfuscate` 以**函数粒度**工作：所有候选函数逐个尝试，成功者各自生成包装器与
运行时实例（不重叠的源码范围一次性打补丁），失败者在 `fallback: "native"` 下
保留原生并给出 `BYV101` 诊断，默认 `fallback: "error"` 则直接中断构建；
`BYV100` 汇总成功数量。候选函数嵌套在另一个候选函数体内时，随外层一并虚拟化，
并给出 `BYV104` 说明未重复处理。设置 `aggregate: "module"` 时，同一文件的多个
目标由 `relocateFunctionGroups` 搬到互不重叠的编号空间后编进**同一个模块**：
常量池、函数表与运行时实例各只有一份；聚合失败会退回逐个编译，以便按函数粒度
回退并定位失败者。目标函数子树里出现编译器不认识的节点类型时，
在**解析器边界**就抛出携带 `BYV105` 诊断的 `ByteveilError`（区间指向第一个
不受支持的节点），而不是等 IR builder 走到那一句才失败；`fallback: "native"`
下同样按 `BYV101` 回退。目标函数引用宿主作用域绑定时按 `hostBindings` 处理
（默认 `"bridge"`）：模块顶层声明被编译成 getter / setter 活桥接（`BYV106`），
读写直达原绑定，`const` / `import` 的写入与 TDZ 由宿主引擎报错，与原生一致；
引用外层函数作用域里的绑定时无法桥接（每次调用都有自己的绑定），构建期以
`BYV108` 拒绝，`fallback: "native"` 时只回退该目标并给出 `BYV101`；未桥接的
同名声明给出 `BYV107` 警告。默认 CLI `build` 输出
`format=module` 并写入运行时 import，产物可被打包器直接消费。

`obfuscate` 返回 `{ code, diagnostics, usedOpcodes }`，其中 `usedOpcodes` 是本次产物实际
使用的逻辑 Opcode 并集；不再计算或返回特性集合。运行时默认只有一个入口：

- `byteveil/runtime`：核心解释器 + 全部语法特性（`@byteveil/core/runtime` 等价）。

构建插件统一插入该入口；`runtimeSpecifier` 可替换为自定义运行时模块。`createRuntime()`
的可选 `supportedOpcodes` 白名单会在创建期拒绝白名单外的字节码，而不是等到执行时
才抛 invalid opcode。`scripts/generate-runtime.mjs` 是可按 `usedOpcodes` 生成精简解释器的
构建期原型（剔除未用的 `case` 与 `OP_HANDLERS` 分支，实测 113 KB → 46 KB）；默认产物
尚未接入该生成器，接入前需要先定跨文件共享 chunk 的策略。

`AWAIT` / `YIELD` / `YIELD_DELEGATE` / `DISPOSE` 依赖 `run` 生成器的 `yield`，
无法移出核心解释器，暂不拆分（需“双解释器”才能彻底剔除 async/generator）。



## 13. 公共 API 与 CLI

### 13.1 配置接口

```ts
export interface ByteveilOptions {
  sourceType?: "script" | "module";
  ecmaVersion?: "latest" | number;

  virtualization?: {
    mode?: "annotation" | "include" | "selective";
    include?: string[];
    fallback?: "native" | "error";
  };

  vm?: {
    runtime?: "switch";
    debug?: boolean;
  };

  obfuscation?: {
    opcodeRandomization?: boolean;
    operandEncoding?: boolean;
    instructionFusion?: boolean;
  };

  output?: {
    format?: "iife" | "module";
    sourceMap?: boolean;
  };
}
```

### 13.2 API 示例

```ts
import { obfuscate } from "byteveil";

const result = await obfuscate(sourceCode, {
  sourceType: "module",
  virtualization: {
    mode: "annotation",
    fallback: "error",
  },
  obfuscation: {
    opcodeRandomization: true,
    operandEncoding: true,
  },
});

console.log(result.code);
```

### 13.3 CLI 示例

```bash
# 基础混淆
byteveil src.js -o dist.js

# 严格模式：标记为虚拟化但无法支持的函数直接报错
byteveil src.js -o dist.js --fallback error

# 输出逻辑字节码报告
byteveil src.js -o dist.js --dump-bytecode

# 可复现构建（仅用于调试/回归）
byteveil src.js -o dist.js --seed 123456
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
| 公共配置类型 | `ByteveilOptions` |
| 配置文件 | `byteveil.config.ts` |
| 默认输出文件 | `byteveil.js` |
| Runtime 标识 | `ByteveilRuntime` |

对外 API 优先从主包 `byteveil` 导出。`@byteveil/core` 和 `@byteveil/cli` 仅在确有独立发布与复用需求时再拆分，MVP 不必为了 monorepo 形式增加额外复杂度。

主入口只放稳定 API：`obfuscate`、`compile`、`createRuntime`、诊断、字节码容器与反汇编、产物拼装。
IR、字节码构建器、执行桥接等实现构件在 `@byteveil/core/advanced`，不承诺兼容；
`0.x` 期间每多一个主入口导出，就多一份兼容负担。

## 14. 项目目录结构

```text
byteveil/
├── packages/
│   ├── core/
│   │   └── src/
│   │       ├── frontend/              # 源码 → AST（前端）
│   │       │   ├── parser/
│   │       │   │   ├── parser-adapter.ts
│   │       │   │   ├── acorn-adapter.ts
│   │       │   │   └── ast-types.ts
│   │       │   └── ast/
│   │       │       ├── visitor.ts
│   │       │       └── directives.ts
│   │       ├── analysis/
│   │       │   ├── scope.ts            # ScopeAnalyzer（入口 + 对外类型视图）
│   │       │   ├── scope/             # 分层实现：types / helpers / base / patterns /
│   │       │   │                      # classes / functions / expressions / statements
│   │       │   ├── binding.ts
│   │       │   └── references.ts
│   │       ├── ir/
│   │       │   ├── nodes.ts
│   │       │   ├── builder.ts          # IRBuilder（函数入口与收尾）
│   │       │   ├── builder/           # 分层实现：types / helpers / base / patterns /
│   │       │   │                      # expressions / classes / statements
│   │       │   ├── successors.ts       # 基本块后继（含 cmp-branch 的指令级出边）
│   │       │   ├── optimizer.ts        # 窥孔融合 / 折叠 / 跳转线索化
│   │       │   ├── constant-prop.ts    # 常量传播与死存储
│   │       │   ├── slots.ts            # 临时槽位复用
│   │       │   ├── cfg.ts
│   │       │   └── verifier.ts
│   │       ├── bytecode/           # 编译期与运行期共用的契约：指令集 / 容器 / 编解码
│   │       │   ├── isa.ts
│   │       │   ├── opcodes.ts
│   │       │   ├── container.ts
│   │       │   ├── reader.ts
│   │       │   ├── compiler.ts
│   │       │   ├── transform.ts
│   │       │   ├── compress.ts      # LZSS 压缩 / 解压（P4）
│   │       │   ├── serializer.ts
│   │       │   └── disassembler.ts
│   │       ├── backend/            # 后端：IR → 字节码 → 产物
│   │       │   ├── output/
│   │       │   │   ├── source-patcher.ts
│   │       │   │   └── bundle.ts
│   │       │   └── execute.ts          # 编译产物 → 运行时的执行桥接
│   │       ├── runtime-entry.ts        # 唯一的完整运行时入口
│   │       ├── runtime/
│   │       │   ├── loader.ts           # createRuntime 再导出
│   │       │   └── vm/                 # 唯一运行时实现（类 + 子模块）
│   │       │       ├── runtime.ts      # 核心解释器 + createRuntime（装配全部特性）
│   │       │       ├── interpreter.ts  # 表驱动处理器 + 热路径内联 switch
│   │       │       ├── helpers.ts
│   │       │       ├── completion.ts   # 完成记录与 super() 绑定
│   │       │       └── features/
│   │       │           ├── classes/    # 类 / 私有成员 Opcode 处理器
│   │       │           ├── iterators/  # 迭代器 Opcode 处理器
│   │       │           ├── methods/    # 方法 / 访问器 / 字段 / super 处理器
│   │       │           ├── delegation/ # yield* 委托状态
│   │       │           └── resources/  # using 释放钩子
│   │       ├── diagnostics/
│   │       │   ├── diagnostic.ts
│   │       │   └── formatter.ts
│   │       └── index.ts
│   └── cli/
│       └── src/
│           ├── cli.ts
│           └── commands/
├── tests/
│   ├── parser/
│   ├── analysis/
│   ├── ir/
│   ├── bytecode/
│   ├── runtime/
│   ├── differential/
│   ├── fixtures/
│   └── integration/
├── benchmarks/
├── docs/
├── package.json
├── tsconfig.json
└── README.md
```


目录采用 `byteveil/` 作为仓库根目录。MVP 可以先以单一公开包发布；若采用 workspace，建议内部包名使用 `@byteveil/core` 与 `@byteveil/cli`，对用户仍优先暴露 `byteveil` 主包和 `byteveil` 命令。

## 15. 测试策略

### 15.1 单元测试

每个模块独立测试：Parser Adapter、Visitor、Scope Analyzer、Eligibility Analyzer、IR Builder、Verifier、Bytecode Compiler、Serializer、Decoder 和 Runtime。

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
4. **Bytecode Tests**：编码/解码往返、跳转目标、栈深验证。
5. **Runtime Tests**：Opcode 语义、帧管理和宿主调用。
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
- **编译**：作用域与绑定、栈式 IR 及验证、逻辑字节码、序列化 / 反序列化 / 反汇编。
- **运行时**：栈式解释器、闭包环境、异常表、类与方法、迭代器、`async/await`、显式资源管理。
- **输出**：局部源码替换、IIFE / ESM 自包含输出、按特性裁剪的运行时。
- **工程化**：种子化 Opcode、常量池扰动、指令融合、可复现构建、CLI、Vite / Rollup / Webpack 插件、性能基准。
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
| Runtime 体积增长 | 输出体积大 | Feature 收集与按需 Runtime 生成 |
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
Intermediate IR:   Custom CFG / three-address-like IR
Bytecode:          Custom versioned ISA
Execution Model:   Stack VM + local slots
Runtime:           Generated JavaScript interpreter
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
