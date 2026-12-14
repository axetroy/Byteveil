/**
 * 混淆入口：受限 JS → 字节码 → 依赖导入运行时的产物。
 *
 * 产物不内嵌运行时，而是引用 `createRuntime`（由使用方 import，或由构建插件自动插入）。
 * 支持 `fallback: "native"` 选择模式：在候选函数中挑选可成功编译者进行虚拟化，
 * 其余保持原生（源码不变）。默认 `fallback: "error"` 保持严格行为。
 */

import { resolveDirective } from "./frontend/ast/directives.js";
import { childNodes, collectFunctions } from "./frontend/ast/visitor.js";
import type { Diagnostic } from "./diagnostics/diagnostic.js";
import {
  ByteveilError,
  error,
  info,
  warning,
} from "./diagnostics/diagnostic.js";
import {
  applyEdits,
  type SourceEdit,
} from "./backend/output/source-patcher.js";
import {
  assembleOutput,
  INLINE_RUNTIME_CLOSE,
  inlineRuntimeOpen,
  toBytecodeLiteral,
  type OutputFormat,
} from "./backend/output/bundle.js";
import { serialize } from "./backend/bytecode/serializer.js";
import { decode } from "./backend/bytecode/decoder.js";
import type { BytecodeModule } from "./backend/bytecode/container.js";
import {
  collectUsedOpcodes,
  permuteConstantPool,
} from "./backend/bytecode/transform.js";
import { OP } from "./backend/bytecode/isa.js";
import {
  compileFunctionNode,
  compileFunctionNodes,
  functionName,
  hasUseStrictDirective,
} from "./compile.js";
import { AcornParserAdapter } from "./frontend/parser/acorn-adapter.js";
import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
  type ParseOptions,
  type ProgramNode,
  type SourceType,
} from "./frontend/parser/ast-types.js";

/**
 * 单文件虚拟化选项，`obfuscate()`、CLI 与 `@byteveil/plugin` 共用。
 *
 * 每项都标注了生效默认值。构建插件会在其上层覆盖少数默认值
 * （如 `selection`、`format`），并接管运行时 import 的注入。
 */
export interface ObfuscateOptions {
  /**
   * 源码解析类型：`"module"` 允许顶层 import/export，`"script"` 不允许。
   * @default "module"
   */
  sourceType?: SourceType;
  /**
   * ECMAScript 解析版本；`"latest"` 跟随内置 acorn 支持的最高版本。
   * @default "latest"
   */
  ecmaVersion?: ParseOptions["ecmaVersion"];
  /**
   * 只虚拟化同名函数，优先级高于 {@link ObfuscateOptions.selection}，
   * 此时 `@virtualize` 注释被忽略。适合单文件精确指定目标。
   * @default undefined（按 selection 选择候选）
   */
  functionName?: string;
  /**
   * 候选选择模式。
   * - `"auto"`：模块内存在 `@virtualize` 时只选被标注的函数，否则全部函数成为候选；
   * - `"annotated"`：只选被 `@virtualize` 标注的函数，未标注的一律保持原生，
   *   适合构建插件等「不应越权改写」的场景。
   * @default "auto"
   */
  selection?: "auto" | "annotated";
  /**
   * 产物模块格式：`"module"` 保留顶层 import/export，`"iife"` / `"script"`
   * 会把代码包进函数作用域。打包器场景只能用 `"module"`。
   * @default "module"
   */
  format?: OutputFormat;
  /**
   * 混淆种子：决定 opcode 物理编号与常量池置换，同一种子可复现同一份字节码。
   * 省略时等价于 `0`。
   * @default undefined（等价于 0）
   */
  seed?: number;
  /**
   * 候选函数无法编译时的回退策略。
   * - `"error"`：立即抛错中断构建；
   * - `"native"`：跳过该函数、保留原生实现，并给出 `BYV101` 诊断。
   * @default "error"
   */
  fallback?: "native" | "error";
  /**
   * 虚拟化函数引用宿主作用域绑定时如何处理。
   *
   * - `"bridge"`：为这些名字生成 getter / setter 活桥接，读写直达原绑定；
   * - `"off"`：不生成桥接，产物保持旧行为（只能读到全局对象上的同名属性，
   *   宿主局部绑定会在运行期抛 `ReferenceError`）；
   * - `"error"`：检测到宿主绑定引用就中断构建，适合不允许产物依赖宿主作用域的场景。
   *
   * 目前只桥接模块顶层声明；外层函数里的局部绑定会给出 `BYV107` 警告。
   * @default "bridge"
   */
  hostBindings?: "bridge" | "off" | "error";
  /**
   * 运行时模块标识符，仅用于 `emitRuntimeImport` 与构建插件自动插入 import。
   * 设置后不再按特性集合推导入口。
   * @default "byteveil/runtime"
   */
  runtimeSpecifier?: string;
  /**
   * 是否在产物头部写入 `import { createRuntime } from …`。
   * 构建插件固定开启该选项。源码只引用、未声明同名全局时，导入改用别名，
   * 避免遮蔽用户读的那个全局。
   * @default false
   */
  emitRuntimeImport?: boolean;
  /**
   * 是否把打包后的运行时源码内联进产物（产物自包含，无外部依赖）。
   * 开启时必须同时提供 {@link ObfuscateOptions.runtimeSource}；构建插件会忽略该选项。
   * @default false
   */
  inlineRuntime?: boolean;
  /**
   * 已打包为单文件的运行时脚本源码（需包含 `createRuntime`）。
   * `inlineRuntime: true` 时必填；其中的 `export` 语句会被剔除后前置到产物。
   * 构建插件会忽略该选项。
   * @default undefined
   */
  runtimeSource?: string;
  /**
   * 直接提供已序列化字节码，跳过源码编译（编程式场景）。
   * 提供后只处理一个函数，`@virtualize` 选择逻辑不再适用；构建插件不使用。
   * @default undefined
   */
  bytecode?: Uint8Array;
  /**
   * 虚拟化入口函数编号，配合 {@link ObfuscateOptions.bytecode} 使用。
   * 构建插件不使用。
   * @default 0
   */
  functionId?: number;
  /**
   * 是否对字节码容器载荷做 LZSS 压缩；仅在压缩后确实更小时采用。
   * @default false
   */
  compression?: boolean;
  /**
   * 目标函数是否代表脚本全局代码（测试运行器把脚本体包进函数时使用）。
   * 开启后顶层 `var` / 函数声明会同步为全局对象属性。构建插件不使用。
   * @default false
   */
  globalCode?: boolean;
  /**
   * 产物聚合粒度。`"module"` 会把同一文件里的多个目标编进**同一个模块**：
   * 共享一份常量池、一张函数表与一个运行时实例（`createRuntime` 只调用一次）。
   * 目标无法编译时退回逐个编译，以便按函数粒度回退并定位失败者。
   * @default "function"
   */
  aggregate?: "function" | "module";
  /** 字节码层的可选混淆项。 */
  obfuscation?: {
    /**
     * 打乱常量池顺序；需要同时提供 {@link ObfuscateOptions.seed} 才能稳定复现。
     * @default false
     */
    constantPoolShuffle?: boolean;
  };
}

export interface ObfuscateResult {
  /**
   * 产物源码；没有候选函数时原样返回输入源码。
   * 是否注入了运行时 import 取决于 `emitRuntimeImport` / `inlineRuntime`。
   */
  readonly code: string;
  /**
   * 编译诊断：`BYV100` 汇总成功数量，`BYV101` 回退原生，`BYV102` 无候选，
   * `BYV103` 命中动态代码，`BYV104` 目标已包含在外层虚拟化范围内。
   */
  readonly diagnostics: Diagnostic[];
}

/** 取原始源码中的形参列表文本。 */
function paramListText(fn: FunctionLikeNode, source: string): string {
  const params = field(fn, "params");
  if (!Array.isArray(params) || params.length === 0) return "";
  const first = params[0] as { start: number };
  const last = params[params.length - 1] as { end: number };
  return source.slice(first.start, last.end);
}

/** 生成 VM 调用包装器。 */
function makeWrapper(
  fn: FunctionLikeNode,
  functionId: number,
  source: string,
  runtimeVar = "__byteveil",
  strict = false,
): string {
  const params = paramListText(fn, source);
  const call = `${runtimeVar}.call(${functionId}, Array.prototype.slice.call(arguments), this)`;
  const id = field(fn, "id") as { name?: unknown } | null;
  const name = id && typeof id.name === "string" ? id.name : "";
  // 严格函数要在包装器里保留严格性：否则 `this` 在到达运行时前就被
  // 改写为全局对象（包装器自身的函数体是新建的，不继承原函数的严格标志）。
  const body = strict ? `"use strict"; return ${call};` : `return ${call};`;

  if (fn.type === "FunctionDeclaration") {
    return `function ${name}(${params}) { ${body} }`;
  }
  if (fn.type === "FunctionExpression") {
    return `(function${name ? ` ${name}` : ""}(${params}) { ${body} })`;
  }
  throw new Error("M3: arrow function virtualization is not supported");
}

/**
 * 取一个不与源码顶层标识符冲突的辅助变量名。
 *
 * 产物会往模块作用域写入辅助变量；与用户声明同名会让整份产物在解析阶段就报
 * `Identifier has already been declared`，比任何语义问题都严重。
 */
function reserveName(base: string, used: Set<string>): string {
  let name = base;
  let index = 1;
  while (used.has(name)) {
    name = `${base}${index}`;
    index += 1;
  }
  used.add(name);
  return name;
}

/** 生成把导入绑定注入 VM 全局对象的初始化代码（`hostBindings: "off"` 的旧路径）。 */
function buildLegacyGlobalsInit(
  globalsVar: string,
  names: readonly string[],
): string {
  const lines = names.map(
    (name) => `${globalsVar}[${JSON.stringify(name)}] = ${name};`,
  );
  return `var ${globalsVar} = Object.create(globalThis);\n${lines.join("\n")}\n`;
}

/**
 * 生成宿主绑定的活桥接：每个名字一个 accessor，读写直达宿主作用域里的原绑定。
 *
 * 必须是 accessor，不能是取值拷贝：拷贝会让 `let` 的后续写入与 `import` 的活绑定
 * 全部失效。accessor 与绑定同处一个作用域，因此 TDZ、`const` / `import` 的写入报错
 * 都由宿主引擎给出，与原生一致，不需要在 VM 里模拟。
 *
 * 两边都包一层 try：产物被搬到别的作用域后，绑定名在 accessor 里就变成未解析名，
 * 原生只会抛一句「K is not defined」，看不出是桥接失效。`errorVar` 把这种情况换成
 * 带名字与原因的 ReferenceError；setter 里的 `void name` 先读一次，避免非严格
 * 模式下 `K = v` 直接静默创建一个全局属性。
 */
function buildHostBridge(
  globalsVar: string,
  names: readonly string[],
  errorVar: string,
): string {
  if (names.length === 0) return "";
  const lines = names.map((name) => {
    const key = JSON.stringify(name);
    return (
      `Object.defineProperty(${globalsVar}, ${key}, ` +
      `{ get: function () { try { return ${name}; } catch (e) { throw ${errorVar}(${key}, e); } }, ` +
      `set: function (v) { try { void ${name}; ${name} = v; } catch (e) { throw ${errorVar}(${key}, e); } }, ` +
      `configurable: true });`
    );
  });
  const helper =
    `function ${errorVar}(name, cause) {\n` +
    `  if (cause && cause.name === "ReferenceError") {\n` +
    `    return new ReferenceError('byteveil: host binding "' + name + '" is unreachable from the bridge; the output is probably outside the module scope that declares it. ' + cause.message);\n` +
    `  }\n` +
    `  return cause;\n` +
    `}\n`;
  return `var ${globalsVar} = Object.create(globalThis);\n${helper}${lines.join("\n")}\n`;
}

/** 剔除运行时源码中的 `export` 语句，使其可作为普通脚本前置到产物中。 */
function stripExportStatements(source: string): string {
  const lines = source.split("\n");
  const out: string[] = [];
  let inExport = false;
  for (const line of lines) {
    if (inExport) {
      if (line.trim().endsWith("};")) inExport = false;
      continue;
    }
    if (line.trim().startsWith("export")) {
      if (line.trim().endsWith("};")) continue;
      inExport = true;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** 一份运行时实例：一个变量名 + 一坨载荷。多目标聚合时被共享。 */
interface RuntimeInstance {
  readonly runtimeVar: string;
  readonly bytes: Uint8Array;
}

/** 单个目标函数的构建结果（尚未拼装成最终产物）。 */
interface TargetBuild {
  readonly name: string;
  /** 被替换的目标节点，用于分析它所在位置可见的宿主绑定。 */
  readonly target: FunctionLikeNode;
  readonly edit: SourceEdit;
  /** 该目标的包装器调用哪份运行时实例。 */
  readonly instance: RuntimeInstance;
  readonly usesImportMeta: boolean;
  readonly usesImportFn: boolean;
  /** 该目标未解析的标识符名，供产物层判断哪些名字要桥接。 */
  readonly unresolved: ReadonlySet<string>;
}

/**
 * 递归收集绑定模式中的标识符（支持解构模式）。
 *
 * 只收集绑定名：默认值、计算键里的表达式由遍历当引用处理。
 */
function collectBindingNames(node: Node, names: Set<string>): void {
  switch (node.type) {
    case "Identifier": {
      names.add(String(field(node, "name")));
      break;
    }
    case "ObjectPattern": {
      const properties = field(node, "properties");
      if (Array.isArray(properties)) {
        for (const prop of properties) {
          const p = asNode(prop);
          if (!p) continue;
          if (p.type === "RestElement") {
            const arg = asNode(field(p, "argument"));
            if (arg) collectBindingNames(arg, names);
          } else {
            const value = asNode(field(p, "value"));
            if (value) collectBindingNames(value, names);
          }
        }
      }
      break;
    }
    case "ArrayPattern": {
      const elements = field(node, "elements");
      if (Array.isArray(elements)) {
        for (const el of elements) {
          if (!el) continue;
          const e = asNode(el);
          if (e) collectBindingNames(e, names);
        }
      }
      break;
    }
    case "AssignmentPattern": {
      const left = asNode(field(node, "left"));
      if (left) collectBindingNames(left, names);
      break;
    }
    // MemberExpression、Literal 等不是绑定目标，忽略
    default:
      break;
  }
}

/**
 * 产物层的宿主作用域树。
 *
 * 不是完整的 JS 作用域模型：只关心「目标位置能看到哪些宿主声明」，用于区分
 * 可桥接的模块顶层绑定与不可达的外层绑定。
 */
interface HostScope {
  readonly parent: HostScope | null;
  /** 函数作用域（`var` 提升目标）；模块作用域也算函数作用域。 */
  readonly isFunction: boolean;
  readonly names: Set<string>;
}

/** 一次遍历得到的宿主声明信息。 */
interface HostScopeAnalysis {
  /** 模块顶层声明名。 */
  readonly topLevel: ReadonlySet<string>;
  /** 模块 `import` 的本地绑定名。 */
  readonly imported: ReadonlySet<string>;
  /** 整份源码里任意位置声明过的名字（含函数参数、块内声明）。 */
  readonly declared: ReadonlySet<string>;
  /**
   * 源码里引用到、但整份模块都没声明的名字（也就是最终落到全局的词法引用）。
   *
   * 产物在同一模块里注入的辅助变量会遮蔽同名的全局，所以命名时要一并避开。
   */
  readonly globalReferences: ReadonlySet<string>;
  /** 目标所在位置确实可见的宿主绑定（不含模块顶层）。 */
  visibleAt(target: Node): ReadonlySet<string>;
}

/** 从当前作用域向上找到最近的函数作用域。 */
function functionScopeOf(scope: HostScope): HostScope {
  let current = scope;
  while (!current.isFunction && current.parent !== null) {
    current = current.parent;
  }
  return current;
}

/**
 * 单次遍历整个 AST，同时算出：顶层声明、全部声明、每个目标位置可见的绑定。
 *
 * 合并成一次是因为三者需要同一套作用域信息：分别遍历时会各写一份「跳过位置
 * 字段」的递归，还容易对 `var` 提升、`for` 头部声明这类细节给出不一致的结论。
 * 名字先声明、后统一求并集，所以声明写在引用之后也能正确命中。
 */
function analyzeHostScopes(
  ast: ProgramNode,
  targets: readonly Node[],
): HostScopeAnalysis {
  const moduleScope: HostScope = {
    parent: null,
    isFunction: true,
    names: new Set(),
  };
  const declared = new Set<string>();
  const imported = new Set<string>();
  const referenced = new Set<string>();
  const targetNodes = new Set<Node>(targets);
  const chainByTarget = new Map<Node, HostScope>();
  const visibleCache = new Map<HostScope, Set<string>>();

  const addPattern = (
    value: unknown,
    scope: HostScope,
    record?: Set<string>,
  ): void => {
    const node = asNode(value);
    if (!node) return;
    const names = new Set<string>();
    collectBindingNames(node, names);
    for (const name of names) {
      scope.names.add(name);
      declared.add(name);
      record?.add(name);
    }
  };

  const blockScope = (parent: HostScope): HostScope => ({
    parent,
    isFunction: false,
    names: new Set(),
  });

  const visitFunction = (node: FunctionLikeNode, scope: HostScope): void => {
    const inner: HostScope = {
      parent: scope,
      isFunction: true,
      names: new Set(),
    };
    if (node.type === "FunctionExpression")
      addPattern(field(node, "id"), inner);
    const params = field(node, "params");
    if (Array.isArray(params)) {
      for (const param of params) {
        addPattern(param, inner);
        // 参数默认值里可能有嵌套函数，它们的作用域在这层之内。
        const p = asNode(param);
        if (p) visitChildren(p, inner);
      }
    }
    const body = asNode(field(node, "body"));
    if (body) visit(body, inner);
  };

  const visitChildren = (node: Node, scope: HostScope): void => {
    for (const child of childNodes(node)) visit(child, scope);
  };

  const visit = (node: Node, scope: HostScope): void => {
    if (targetNodes.has(node)) chainByTarget.set(node, scope);
    switch (node.type) {
      case "FunctionDeclaration": {
        addPattern(field(node, "id"), scope);
        visitFunction(node as FunctionLikeNode, scope);
        return;
      }
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        visitFunction(node as FunctionLikeNode, scope);
        return;
      }
      case "VariableDeclaration": {
        // `var` 提升到最近的函数作用域；`let` / `const` 留在当前块。
        const isVar = String(field(node, "kind")) === "var";
        const owner = isVar ? functionScopeOf(scope) : scope;
        const declarations = field(node, "declarations");
        if (Array.isArray(declarations)) {
          for (const decl of declarations) {
            const d = asNode(decl);
            if (d) addPattern(field(d, "id"), owner);
          }
        }
        visitChildren(node, scope);
        return;
      }
      case "ImportDeclaration": {
        const specifiers = field(node, "specifiers");
        if (Array.isArray(specifiers)) {
          for (const spec of specifiers) {
            const s = asNode(spec);
            if (s) addPattern(field(s, "local"), scope, imported);
          }
        }
        return;
      }
      case "ClassDeclaration": {
        addPattern(field(node, "id"), scope);
        visitChildren(node, scope);
        return;
      }
      case "ClassExpression": {
        // 类名只在类体内可见。
        const inner = blockScope(scope);
        addPattern(field(node, "id"), inner);
        visitChildren(node, inner);
        return;
      }
      case "CatchClause": {
        const inner = blockScope(scope);
        addPattern(field(node, "param"), inner);
        const body = asNode(field(node, "body"));
        if (body) visit(body, inner);
        return;
      }
      case "BlockStatement": {
        visitChildren(node, blockScope(scope));
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        // 头部声明只属于循环自己的作用域，循环之后不可见。
        const head = asNode(
          field(node, node.type === "ForStatement" ? "init" : "left"),
        );
        const inner =
          head !== undefined && head.type === "VariableDeclaration"
            ? blockScope(scope)
            : scope;
        visitChildren(node, inner);
        return;
      }
      case "SwitchStatement": {
        // 所有 case 共用 switch 自己的块级作用域：`case 1: let x` 在 `case 2:`
        // 里也可见（分支穿透共享一个作用域），但 switch 之后不可见。
        visitChildren(node, blockScope(scope));
        return;
      }
      case "StaticBlock": {
        // 类静态块的 `var` 不会提升到外层函数，它有自己的 var 作用域。
        const inner: HostScope = {
          parent: scope,
          isFunction: true,
          names: new Set(),
        };
        visitChildren(node, inner);
        return;
      }
      case "Identifier": {
        // 绑定位置的标识符也会走到这里，但它的名字已经进了 declared，
        // 求 globalReferences 时会被差掉，所以不必单独记节点。
        referenced.add(String(field(node, "name")));
        return;
      }
      default:
        visitChildren(node, scope);
    }
  };

  const visibleFrom = (scope: HostScope | null): Set<string> => {
    // 模块作用域走 accessor 桥接，不算「不可达的宿主绑定」。
    if (scope === null || scope.parent === null) return new Set();
    const cached = visibleCache.get(scope);
    if (cached) return cached;
    const names = new Set(scope.names);
    for (const name of visibleFrom(scope.parent)) names.add(name);
    visibleCache.set(scope, names);
    return names;
  };

  visit(ast, moduleScope);

  // 先声明后引用都能命中：声明集合在这里才最终确定。
  const globalReferences = new Set<string>();
  for (const name of referenced) {
    if (!declared.has(name)) globalReferences.add(name);
  }

  return {
    topLevel: moduleScope.names,
    imported,
    declared,
    globalReferences,
    visibleAt(target: Node) {
      return visibleFrom(chainByTarget.get(target) ?? null);
    },
  };
}

/** 为目标函数编译字节码并生成包装器 + 运行时初始化行。 */
function buildTarget(
  source: string,
  target: FunctionLikeNode,
  options: ObfuscateOptions,
  ast: ProgramNode,
  index: number,
  usedNames: Set<string>,
  hostNames: ReadonlySet<string>,
): TargetBuild {
  const name = functionName(target);
  let bytes: Uint8Array;
  let module: BytecodeModule;
  let strict = false;
  // 外部字节码不经过分析器，拿不到未解析名；此时退回只桥接 import。
  let unresolved = new Set<string>();

  if (options.bytecode) {
    // 外部字节码（插件 / 编程式）：直接使用，不再编译。
    bytes = options.bytecode;
    module = decode(bytes);
  } else {
    const compiled = compileFunctionNode(
      target,
      0,
      hasUseStrictDirective(ast),
      options.globalCode === true,
      // 模块顶层声明名：让 `delete name` 回到原生语义（解析到绑定，返回 false）。
      // 这里只能用声明名，不能用命名避让集合：全局引用仍然可删。
      hostNames,
    );
    module = compiled.module;
    strict = compiled.ir.strict;
    unresolved = new Set(compiled.unresolved);
    bytes = serializeModule(module, options);
  }

  const used = collectUsedOpcodes(module);
  // 生成运行时变量名时避开源码中已有的顶层标识符，防止污染用户代码。
  let runtimeVar: string;
  let nextIdx = index;
  do {
    runtimeVar = nextIdx === 0 ? "__byteveil" : `__byteveil${nextIdx}`;
    nextIdx++;
  } while (usedNames.has(runtimeVar));
  const wrapper = makeWrapper(
    target,
    options.functionId ?? 0,
    source,
    runtimeVar,
    strict,
  );

  return {
    name,
    target,
    edit: { start: target.start, end: target.end, replacement: wrapper },
    instance: { runtimeVar, bytes },
    usesImportMeta: used.has(OP.LOAD_IMPORT_META),
    usesImportFn: used.has(OP.DYNAMIC_IMPORT),
    unresolved,
  };
}

/** 把整份载荷压成一次序列化所需的字节（含常量池置换与种子下发）。 */
function serializeModule(
  module: BytecodeModule,
  options: ObfuscateOptions,
): Uint8Array {
  let prepared = module;
  if (options.obfuscation?.constantPoolShuffle && options.seed !== undefined) {
    prepared = permuteConstantPool(prepared, options.seed);
  }
  // Opcode 随机化种子随容器一起下发，运行时据此还原物理→逻辑映射。
  prepared = { ...prepared, seed: options.seed ?? 0 };
  return serialize(prepared, { compression: options.compression === true });
}

/**
 * 多目标聚合：把 `targets` 的全部函数树编译进一个模块，共享一份载荷与运行时实例。
 *
 * 各目标的编号空间由 `relocateFunctionGroups` 分开，函数表下标即包装器的调用号。
 */
function buildAggregate(
  source: string,
  targets: readonly FunctionLikeNode[],
  options: ObfuscateOptions,
  ast: ProgramNode,
  usedNames: Set<string>,
  hostNames: ReadonlySet<string>,
): TargetBuild[] {
  const compiled = compileFunctionNodes(
    targets,
    hasUseStrictDirective(ast),
    options.globalCode === true,
    hostNames,
  );
  const bytes = serializeModule(compiled.module, options);
  const used = collectUsedOpcodes(compiled.module);
  const unresolved = compiled.unresolved;

  let runtimeVar = "__byteveil";
  let nextIdx = 1;
  while (usedNames.has(runtimeVar)) {
    runtimeVar = `__byteveil${nextIdx}`;
    nextIdx++;
  }
  const instance: RuntimeInstance = { runtimeVar, bytes };

  return compiled.targets.map((unit, index) => {
    const target = targets[index]!;
    const wrapper = makeWrapper(
      target,
      unit.functionId,
      source,
      runtimeVar,
      unit.strict,
    );
    return {
      name: unit.name,
      target,
      edit: { start: target.start, end: target.end, replacement: wrapper },
      instance,
      usesImportMeta: used.has(OP.LOAD_IMPORT_META),
      usesImportFn: used.has(OP.DYNAMIC_IMPORT),
      unresolved,
    };
  });
}

/**
 * 混淆入口：把受限 JS 源码编译为依赖运行时的产物。
 *
 * 默认按 `selection: "auto"` 选择候选：无 `@virtualize` 时全部函数参与编译；
 * 任一函数编译失败时按 `fallback` 决定中断（默认）还是回退原生。
 *
 * @param source 源码文本
 * @param options 编译选项，默认值见 {@link ObfuscateOptions}
 * @returns 产物源码、诊断与实际用到的运行时特性
 * @throws 当候选编译失败且 `fallback` 为 `"error"`（默认）时，抛出底层编译错误
 */
export function obfuscate(
  source: string,
  options: ObfuscateOptions = {},
): ObfuscateResult {
  const parseOptions: ParseOptions = {
    sourceType: options.sourceType ?? "module",
    ecmaVersion: options.ecmaVersion ?? "latest",
    preserveComments: true,
  };

  const { ast, comments } = new AcornParserAdapter().parse(
    source,
    parseOptions,
  );
  const functions = collectFunctions(ast);
  const annotated = functions.filter(
    (fn) => resolveDirective(fn, comments, source) === "virtualize",
  );

  const selection = options.selection ?? "auto";
  let candidates = options.functionName
    ? functions.filter((fn) => functionName(fn) === options.functionName)
    : selection === "annotated" || annotated.length > 0
      ? annotated
      : functions;
  // 外部字节码只有一份，不能给多个函数复用。
  if (options.bytecode) candidates = candidates.slice(0, 1);

  // 一次遍历拿到全部宿主声明信息：顶层名（桥接与辅助变量命名）、全部声明名
  // （诊断）、以及每个目标位置真正可见的宿主绑定（拒绝判定）。
  const hostScopes = analyzeHostScopes(ast, candidates);
  // 顶层声明名：编译期判定 `delete name`、以及桥接用，不能混入别的名字。
  const hostBindingNames = hostScopes.topLevel;
  // 命名避让集合：辅助变量与运行时变量都在用户模块里声明，同名的全局引用会被
  // 我们遮蔽，所以除了顶层声明还要避开源码里引用却没声明的全局名。后续生成
  // 的名字会往这份里加，不会污染 hostBindingNames。
  const usedNames = new Set([
    ...hostBindingNames,
    ...hostScopes.globalReferences,
  ]);

  const fallback = options.fallback ?? "error";
  const diagnostics: Diagnostic[] = [];
  const builds: TargetBuild[] = [];

  // 聚合粒度：多个目标合进一份模块与一份运行时实例。
  // 聚合失败时退回逐个编译，这样错误能落到具体函数上，`fallback: "native"`
  // 也仍然只回退失败的那个。
  if (
    (options.aggregate ?? "function") === "module" &&
    !options.bytecode &&
    candidates.length > 1
  ) {
    const roots: FunctionLikeNode[] = [];
    const nested: FunctionLikeNode[] = [];
    for (const target of candidates) {
      const covering = roots.find(
        (root) => target.start < root.end && root.start < target.end,
      );
      if (covering) {
        nested.push(target);
        continue;
      }
      roots.push(target);
    }
    if (roots.length > 1) {
      try {
        builds.push(
          ...buildAggregate(
            source,
            roots,
            options,
            ast,
            usedNames,
            hostBindingNames,
          ),
        );
        for (const target of nested) {
          diagnostics.push(
            info(
              "BYV104",
              `函数 "${functionName(target)}" 位于已虚拟化的外层函数内，随外层一并受保护，未重复处理`,
              { start: target.start, end: target.end },
            ),
          );
        }
      } catch (err) {
        builds.length = 0;
        if (fallback === "error") throw err;
      }
    }
  }

  if (builds.length === 0) {
    for (const target of candidates) {
      // 嵌套函数会随外层函数一并编译，不能重复替换重叠的源码范围。
      // 这种情况下也要给出诊断：目标确实被虚拟化了，只是覆盖它的外层在跑。
      const covering = builds.find(
        (b) => target.start < b.edit.end && b.edit.start < target.end,
      );
      if (covering) {
        diagnostics.push(
          info(
            "BYV104",
            `函数 "${functionName(target)}" 位于已虚拟化的外层函数 "${covering.name}" 内，随外层一并受保护，未重复处理`,
            { start: target.start, end: target.end },
          ),
        );
        continue;
      }
      try {
        builds.push(
          buildTarget(
            source,
            target,
            options,
            ast,
            builds.length,
            usedNames,
            hostBindingNames,
          ),
        );
      } catch (err) {
        diagnostics.push(
          warning(
            "BYV101",
            `函数 "${functionName(target)}" 无法虚拟化，已保留原生: ${String(err)}`,
            { start: target.start, end: target.end },
          ),
        );
        if (fallback === "error") throw err;
      }
    }
  }

  // —— 宿主绑定：拒绝不可达的作用域，桥接可达的顶层声明 ——
  //
  // 未解析名在字节码里是 load-global。宿主源码里的声明分两类：
  // 1. 模块顶层：模块体里可以建 accessor，读写直达原绑定，语义与原生一致；
  // 2. 外层函数内部：每次调用都有自己的绑定，模块体里无处安放（VM 也没有
  //    宿主词法环境），虚拟化必然出错，所以构建期拒绝，不再等到运行期才炸。
  const hostBindingMode = options.hostBindings ?? "bridge";

  let droppedByHostBindings = false;
  if (hostBindingMode !== "off") {
    const rejections = builds
      .map((build) => ({
        build,
        names: [...build.unresolved]
          .filter((name) => hostScopes.visibleAt(build.target).has(name))
          .sort(),
      }))
      .filter((entry) => entry.names.length > 0);

    if (rejections.length > 0) {
      if (fallback === "native") {
        // 只退出失败的目标：其余目标照常虚拟化，与编译失败的回退粒度一致。
        for (const { build } of rejections) {
          const index = builds.indexOf(build);
          if (index !== -1) builds.splice(index, 1);
          droppedByHostBindings = true;
          diagnostics.push(
            warning(
              "BYV101",
              `函数 "${build.name}" 无法虚拟化，已保留原生: 引用了外层函数作用域内的绑定`,
              { start: build.edit.start, end: build.edit.end },
            ),
          );
        }
      } else {
        throw new ByteveilError(
          "byteveil: 虚拟化目标引用了外层函数作用域内的绑定",
          rejections.map(({ build, names }) =>
            error(
              "BYV108",
              `函数 "${build.name}" 引用了外层函数作用域内的绑定 ${names.map((n) => JSON.stringify(n)).join(", ")}；VM 没有宿主词法环境，虚拟化后无法访问`,
              { start: build.edit.start, end: build.edit.end },
            ),
          ),
        );
      }
    }
  }

  if (builds.length === 0) {
    // 已逐个报过 BYV101 时不再补一条「没有可虚拟化的函数」：同一个原因报两次
    // 会把真正的失败信息淹掉。
    if (!droppedByHostBindings) {
      diagnostics.push(
        warning(
          "BYV102",
          selection === "annotated"
            ? "没有 @virtualize 标注的函数，已保持原生"
            : "没有可虚拟化的函数，已回退为原生代码",
        ),
      );
    }
    return { code: source, diagnostics };
  }

  const bridgedNames = new Set<string>();
  for (const build of builds) {
    for (const name of build.unresolved) {
      if (hostBindingNames.has(name)) bridgedNames.add(name);
    }
  }
  // 外部字节码拿不到未解析名，只能退回桥接全部 import（accessor 版仍比快照正确）。
  const bridgeNames =
    hostBindingMode !== "bridge"
      ? []
      : options.bytecode
        ? [...new Set([...bridgedNames, ...hostScopes.imported])].sort()
        : [...bridgedNames].sort();

  if (hostBindingMode === "bridge" && bridgeNames.length > 0) {
    diagnostics.push(
      info(
        "BYV106",
        `已桥接宿主绑定: ${bridgeNames.map((n) => JSON.stringify(n)).join(", ")}（产物需与这些声明处在同一模块作用域，移出后运行期抛 ReferenceError）`,
      ),
    );
  }

  // 未桥接但仍会被引用的声明：`off` 模式下的模块顶层名（一定失败），以及
  // 目标可见作用域之外的同名声明（可能只是重名）。无法确认的一律只警告。
  const declaredNames = hostScopes.declared;
  const warned = new Set<string>();
  for (const build of builds) {
    for (const name of build.unresolved) {
      if (warned.has(name)) continue;
      if (hostBindingMode === "bridge" && bridgedNames.has(name)) continue;
      if (!declaredNames.has(name)) continue;
      warned.add(name);
      diagnostics.push(
        warning(
          "BYV107",
          `函数 "${build.name}" 引用的名字 "${name}" 在源码里有声明但没有桥接：运行时会抛 ReferenceError`,
          { start: build.edit.start, end: build.edit.end },
        ),
      );
    }
  }

  if (
    hostBindingMode === "error" &&
    (bridgedNames.size > 0 || warned.size > 0)
  ) {
    throw new ByteveilError(
      'byteveil: 虚拟化目标引用了宿主作用域绑定（hostBindings: "error"）',
      diagnostics.filter((d) => d.code === "BYV106" || d.code === "BYV107"),
    );
  }

  const format = options.format ?? "module";
  if (options.emitRuntimeImport === true && format !== "module") {
    throw new Error(
      "byteveil: emitRuntimeImport requires format=module (imports are not valid in iife/script)",
    );
  }

  // 源码中是否已有 createRuntime 绑定（导入或变量声明）。
  // 如果有，就不自动插入 import { createRuntime }，避免与源码中的
  // 同名导入冲突。用户需要自己处理 createRuntime 的导入和 __byteveil
  // 变量的初始化。
  // 这里只能看顶层声明：`usedNames` 还包含未声明的全局引用，若拿它判断，
  // 源码只是引用宿主提供的 createRuntime 就会跳过初始化，产物直接跑不起来。
  const hasCreateRuntimeBinding = hostBindingNames.has("createRuntime");
  // inlineRuntime 时产物自包含运行时，不再写入外部 import；
  // 运行时源码会直接前置到产物中，createRuntime 由产物自身定义。
  const injectRuntimeImport =
    options.inlineRuntime !== true &&
    options.emitRuntimeImport === true &&
    !hasCreateRuntimeBinding;
  // 源码只引用、未声明宿主提供的全局 createRuntime 时，注入同名 import 会遮蔽
  // 用户读的那个全局（例如 `const probe = createRuntime`）；换一个源码没引用的
  // 别名注入，产物用自己的工厂，用户引用保持原样。
  const runtimeFactory =
    injectRuntimeImport && hostScopes.globalReferences.has("createRuntime")
      ? reserveName("createRuntime", usedNames)
      : "createRuntime";
  const importLine = injectRuntimeImport
    ? `import { createRuntime${
        runtimeFactory === "createRuntime" ? "" : ` as ${runtimeFactory}`
      } } from ${JSON.stringify(
        options.runtimeSpecifier ?? "byteveil/runtime",
      )};\n`
    : "";
  // 只为实际需要的宿主能力生成选项；多个目标共享同一个选项对象。
  // 辅助变量名按源码已有的顶层标识符派生，避免与用户声明撞名。
  const globalsNames =
    hostBindingMode === "bridge" ? bridgeNames : [...hostScopes.imported];
  const globalsVar =
    globalsNames.length > 0 ? reserveName("__bv_globals", usedNames) : "";
  const globalsInit =
    globalsVar === ""
      ? ""
      : hostBindingMode === "bridge"
        ? buildHostBridge(
            globalsVar,
            globalsNames,
            reserveName("__bv_bridge_error", usedNames),
          )
        : buildLegacyGlobalsInit(globalsVar, globalsNames);
  const runtimeOptions: string[] = [];
  if (globalsInit) runtimeOptions.push(`globals:${globalsVar}`);
  if (builds.some((b) => b.usesImportMeta)) {
    runtimeOptions.push(
      'importMeta: typeof __bv_import_meta!=="undefined"?__bv_import_meta:undefined',
    );
  }
  if (builds.some((b) => b.usesImportFn)) {
    runtimeOptions.push(
      'importFn: typeof __bv_import_fn!=="undefined"?__bv_import_fn:undefined',
    );
  }
  const runtimeOptionsName =
    runtimeOptions.length > 0 ? reserveName("__bv_opts", usedNames) : "";
  const runtimeOptionsLine = runtimeOptionsName
    ? `var ${runtimeOptionsName}={${runtimeOptions.join(", ")}};\n`
    : "";

  let inlinePrefix = "";
  let createRuntimeRef = runtimeFactory;
  if (options.inlineRuntime === true) {
    if (typeof options.runtimeSource !== "string") {
      throw new Error(
        "byteveil: inlineRuntime requires a runtimeSource string (bundled runtime script)",
      );
    }
    // 运行时源码包含顶层声明（如 VM 执行器 `run`），直接前置会与产物中
    // 生成的包装函数同名并导致覆盖 / 递归。将运行时封装在独立作用域中，
    // 只把 createRuntime 暴露到产物作用域，避免名称冲突。
    // 这个变量也声明在用户模块里：源码引用同名全局时同样要避让。
    createRuntimeRef = reserveName("__bv_createRuntime", usedNames);
    const stripped = stripExportStatements(options.runtimeSource);
    inlinePrefix = `${inlineRuntimeOpen(createRuntimeRef)}${stripped}${INLINE_RUNTIME_CLOSE}\n`;
  }

  // 同一份运行时实例只初始化一次：聚合模式下多个目标共享同一个实例。
  const instances = [...new Set(builds.map((b) => b.instance))];
  const runtimeSource =
    inlinePrefix +
    importLine +
    globalsInit +
    runtimeOptionsLine +
    instances
      .map((instance) => {
        if (hasCreateRuntimeBinding) {
          // 源码中已有 createRuntime 绑定，不自动生成 __byteveil =
          // createRuntime(...) 行，避免与源码中的导入冲突。用户需要
          // 自己处理运行时导入和 __byteveil 变量的初始化。
          return `// 用户需要自行提供 createRuntime 并初始化 __byteveil 变量\n`;
        }
        return (
          `var ${instance.runtimeVar}=${createRuntimeRef}(${toBytecodeLiteral(instance.bytes)}` +
          `${runtimeOptionsName ? `, ${runtimeOptionsName}` : ""});\n`
        );
      })
      .join("");
  const patched = applyEdits(
    source,
    builds.map((b) => b.edit),
  );
  const code = assembleOutput(runtimeSource, patched, format);

  diagnostics.unshift(
    info("BYV100", `已虚拟化 ${builds.length} 个函数 (${format})`),
  );
  return { code, diagnostics };
}
