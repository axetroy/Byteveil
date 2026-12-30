/**
 * 混淆入口：受限 JS → 字节码 → 依赖导入运行时的产物。
 *
 * 产物不内嵌运行时，而是引用 `createRuntime`（由使用方 import，或由构建插件自动插入）。
 * 支持 `fallback: "native"` 选择模式：在候选函数中挑选可成功编译者进行虚拟化，
 * 其余保持原生（源码不变）。默认 `fallback: "error"` 保持严格行为。
 */

import { resolveDirective } from "./frontend/ast/directives.js";
import { collectFunctions } from "./frontend/ast/visitor.js";
import {
  analyzeModuleScope,
  type ModuleScopeAnalysis,
} from "./analysis/module-scope.js";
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
import { convertEsmToCommonJs } from "./backend/output/commonjs.js";
import {
  assembleOutput,
  INLINE_RUNTIME_CLOSE,
  inlineRuntimeOpen,
  MISSING_RUNTIME_MARKER,
  PRODUCT_MARKER,
  toBytecodeLiteral,
  type OutputFormat,
} from "./backend/output/bundle.js";
import {
  analyzeHostScopes,
  buildHostBridge,
  buildLegacyGlobalsInit,
  buildReadonlyHostGlobals,
  type HostBridgeTdz,
} from "./obfuscate/host-bindings.js";
import { mangleModuleBindings } from "./obfuscate/mangle.js";
import { reserveName } from "./obfuscate/naming.js";
import { rewriteModuleBody } from "./obfuscate/module-body.js";
import { serialize } from "./bytecode/serializer.js";
import { decode } from "./bytecode/decoder.js";

/** 合法标识符才可直接拼进静态宿主词法访问器。 */
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/** 保留字不能作为标识符引用拼进访问器（源码里的属性名等会被误收进 globalReferences）。 */
const RESERVED_WORDS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "await",
]);
import type { BytecodeModule } from "./bytecode/container.js";
import {
  collectUsedOpcodes,
  permuteConstantPool,
} from "./bytecode/transform.js";
import { OP } from "./bytecode/isa.js";
import {
  compileFunctionNode,
  compileFunctionNodes,
  functionName,
  hasUseStrictDirective,
} from "./compile.js";
import { AcornParserAdapter } from "./frontend/parser/acorn-adapter.js";
import {
  field,
  type CommentNode,
  type FunctionLikeNode,
  type ParseOptions,
  type ProgramNode,
  type SourceType,
} from "./frontend/parser/ast-types.js";

/**
 * 产物获取运行时的方式。
 *
 * 三个取值互斥，产物里只会有其中之一：不写运行时、写一条 `import`、
 * 或把打包好的运行时源码前置进产物。
 */
export type RuntimeOutput =
  /** 不写入运行时；产物中的 `createRuntime` 由使用方提供。 */
  | { readonly mode: "none" }
  /** 引入运行时：module 格式写 `import`，commonjs 格式写 `require`。 */
  | { readonly mode: "import"; readonly specifier?: string }
  /** 把 `source`（已打包、含 `createRuntime` 的脚本）前置进产物，自包含。 */
  | { readonly mode: "inline"; readonly source: string };

/**
 * 单文件虚拟化选项，`obfuscate()`、CLI 与 `@byteveil/plugin` 共用。
 *
 * 每项都标注了生效默认值。构建插件会在其上层覆盖少数默认值
 * （如 `selection`、`format`），并固定让产物写入运行时 `import`。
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
   * 产物模块格式：`"module"` 保留顶层 import/export，`"commonjs"` 改用
   * require / exports 输出，`"iife"` 会把代码包进函数作用域。打包器场景只能用 `"module"`。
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
   * 产物如何获得运行时。
   *
   * 用一处判别联合代替旧的 `emitRuntimeImport` / `inlineRuntime` / `runtimeSource`
   * 三个开关：它们组合出的非法状态（例如内嵌但没给源码）只能在运行期报错。
   * @default { mode: "none" }
   */
  runtime?: RuntimeOutput;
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
   * 模块体虚拟化：保留所有顶层 `import` / `export` 声明，把其余顶层语句整体
   * 包进一个虚拟函数。被导出的绑定由模块顶层的 `var` 持有，虚拟函数通过
   * {@link ObfuscateOptions.hostBindings} 桥接写入。
   *
   * 与 `functionName` / `bytecode` 互斥；要求 `sourceType: "module"`（默认）。
   * 顶层 `await` / `arguments` / `yield` 会在构建期被拒绝。
   * @default false
   */
  moduleBody?: boolean;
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
     * 打乱常量池顺序。默认开启；传 `false` 可关闭。
     * 置换序列由 {@link ObfuscateOptions.seed} 决定，相同种子可复现。
     * @default true
     */
    constantPoolShuffle?: boolean;
  };
}

export interface ObfuscateResult {
  /**
   * 产物源码；没有候选函数时原样返回输入源码。
   * 是否写入了运行时取决于 {@link ObfuscateOptions.runtime}。
   */
  readonly code: string;
  /**
   * 编译诊断：`BYV100` 汇总成功数量，`BYV101` 回退原生，`BYV102` 无候选，
   * `BYV103` 命中动态代码，`BYV104` 目标已包含在外层虚拟化范围内。
   */
  readonly diagnostics: Diagnostic[];
  /**
   * 本次产物实际使用的逻辑 Opcode 并集。调用方可据此生成只包含所需分支的
   * 精简运行时；默认产物不依赖此字段，因此不影响现有行为。
   */
  readonly usedOpcodes: ReadonlySet<number>;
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
  /** 该目标字节码实际使用的逻辑 Opcode，供调用方生成精简运行时。 */
  readonly opcodes: ReadonlySet<number>;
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
    opcodes: used,
  };
}

/** 解析本次产物实际使用的种子；常量池、opcode 与宿主桥接共享同一份。 */
function resolveSeed(options: ObfuscateOptions): number {
  // 显式传入 seed（包括 0）时按调用方要求执行，不再套用混淆默认种子。
  if (options.seed !== undefined) return options.seed;
  // 启用 obfuscation 但没给 seed 时用一个固定默认值，保证产物仍可复现。
  return options.obfuscation ? 0x5b5b5b5b : 0;
}

/** 按当前选项从已解析模块中挑选候选函数。 */
function selectTargetFunctions(
  functions: readonly FunctionLikeNode[],
  annotated: readonly FunctionLikeNode[],
  targetName: string | undefined,
  selection: "auto" | "annotated",
): readonly FunctionLikeNode[] {
  return targetName
    ? functions.filter((fn) => functionName(fn) === targetName)
    : selection === "annotated" || annotated.length > 0
      ? annotated
      : functions;
}

/** 引用区间是否落在任一目标函数区间内（区间按 start 排序，先二分定位再回扫）。 */
function isInsideAnyTarget(
  ranges: readonly { readonly start: number; readonly end: number }[],
  refStart: number,
  refEnd: number,
): boolean {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid]!.start <= refStart) lo = mid + 1;
    else hi = mid;
  }
  // 从最后一个起点不超标的区间往回找；函数体区间一般不嵌套，通常一两次命中。
  for (let i = lo - 1; i >= 0; i--) {
    if (ranges[i]!.end >= refEnd) return true;
  }
  return false;
}

/** 收集候选函数体实际引用到的模块顶层绑定，只有这些绑定需要随混淆改名。 */
function collectTargetBindingNames(
  ast: ProgramNode,
  targets: readonly FunctionLikeNode[],
): { readonly names: Set<string>; readonly analysis?: ModuleScopeAnalysis } {
  const names = new Set<string>();
  if (targets.length === 0) return { names };
  const analysis = analyzeModuleScope(ast);
  // 原实现对每个 (绑定引用 × 目标) 做线性扫描，大文件下是 O(B×R×T)。
  // 先按起点排序，再用二分把每个引用的候选区间缩到局部。
  const ranges = targets
    .map((fn) => ({ start: fn.start, end: fn.end }))
    .sort((a, b) => a.start - b.start);
  for (const [name, binding] of analysis.root.bindings) {
    for (const ref of binding.references) {
      if (isInsideAnyTarget(ranges, ref.node.start, ref.node.end)) {
        names.add(name);
        break;
      }
    }
  }
  return { names, analysis };
}

/** 把整份载荷压成一次序列化所需的字节（含常量池置换与种子下发）。 */
function serializeModule(
  module: BytecodeModule,
  options: ObfuscateOptions,
): Uint8Array {
  let prepared = module;
  const seed = resolveSeed(options);
  const obfuscation = options.obfuscation;
  // 一旦启用 obfuscation 选项，常量池字符串即按 seed 异或编码，使产物中
  // 不再出现明文变量名、字符串字面量与函数名；seed 也用于 opcode 随机化
  // 与常量池置换，三者共享同一份种子，容器头部已下发，无需额外字节。
  if (obfuscation?.constantPoolShuffle !== false) {
    prepared = permuteConstantPool(prepared, seed);
  }
  prepared = { ...prepared, seed };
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
  directFunctions?: ReadonlySet<string>,
): TargetBuild[] {
  const compiled = compileFunctionNodes(
    targets,
    hasUseStrictDirective(ast),
    options.globalCode === true,
    hostNames,
    directFunctions,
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
      opcodes: used,
    };
  });
}

/**
 * inline 运行时只用于确认它是合法 script（不含 import/export），解析结果并不使用。
 * 大型项目里同一份运行时会被每个文件传入，校验结果按源码缓存，避免重复解析
 * 上百 KB 的 bundle。上限防止调用方传入大量不同运行时源码时无限增长。
 */
const inlineRuntimeCheckCache = new Map<string, Error | null>();
const INLINE_RUNTIME_CACHE_LIMIT = 16;

/** 返回解析失败的错误（可继续作为 throw 的 cause），成功返回 null。 */
function checkInlineRuntime(source: string): Error | null {
  if (inlineRuntimeCheckCache.has(source)) {
    return inlineRuntimeCheckCache.get(source) ?? null;
  }
  let failure: Error | null = null;
  try {
    new AcornParserAdapter().parse(source, {
      sourceType: "script",
      ecmaVersion: "latest",
      preserveComments: false,
    });
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err));
  }
  if (inlineRuntimeCheckCache.size >= INLINE_RUNTIME_CACHE_LIMIT) {
    inlineRuntimeCheckCache.clear();
  }
  inlineRuntimeCheckCache.set(source, failure);
  return failure;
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
  // 选项组合先校验：不合法的组合不必等到编译完才发现。
  const format = options.format ?? "module";
  const runtime: RuntimeOutput = options.runtime ?? { mode: "none" };
  if (
    runtime.mode === "import" &&
    format !== "module" &&
    format !== "commonjs"
  ) {
    throw new Error(
      'byteveil: runtime mode "import" requires format=module or commonjs (imports are not valid in iife/script)',
    );
  }
  if (runtime.mode === "inline" && typeof runtime.source !== "string") {
    throw new Error(
      'byteveil: runtime mode "inline" requires a runtime source string (bundled runtime script)',
    );
  }

  // 混淆开启时把模块顶层可安全改名的绑定替换成不透明标识符，让桥接键名、
  // 回调标识符与宿主引用都只出现生成名；导入/导出契约通过别名保留。
  // 外部字节码拿不到源码作用域，不在此处理。
  const sourceType = options.sourceType ?? "module";
  const selection = options.selection ?? "auto";
  const effectiveSeed = resolveSeed(options);
  const parseOptions: ParseOptions = {
    sourceType,
    ecmaVersion: options.ecmaVersion ?? "latest",
    preserveComments: true,
  };
  let targetName = options.functionName;
  let moduleBodyTdz: HostBridgeTdz | undefined;
  if (options.moduleBody === true) {
    if (options.bytecode !== undefined) {
      throw new Error("byteveil: moduleBody cannot be combined with bytecode");
    }
    if (options.functionName !== undefined) {
      throw new Error(
        "byteveil: moduleBody cannot be combined with functionName",
      );
    }
    if (sourceType !== "module") {
      throw new Error('byteveil: moduleBody requires sourceType "module"');
    }
    // 整模块虚拟化会用到全部顶层绑定：先改名再改写模块体，生成出来的宿主
    // var 与初始化分发也会使用不透明名。
    if (effectiveSeed !== 0) {
      source = mangleModuleBindings(source, {
        sourceType: "module",
        ecmaVersion: options.ecmaVersion ?? "latest",
        seed: effectiveSeed,
      });
    }
    const rewritten = rewriteModuleBody(source, {
      sourceType: options.sourceType,
      ecmaVersion: options.ecmaVersion,
      seed: effectiveSeed,
    });
    source = rewritten.code;
    targetName = rewritten.functionName;
    moduleBodyTdz = rewritten.tdz
      ? {
          sentinelVar: rewritten.tdz.sentinelName,
          names: new Set(rewritten.tdz.names),
          constNames: new Set(rewritten.tdz.constNames),
        }
      : undefined;
  }

  let ast: ProgramNode | undefined;
  let comments: readonly CommentNode[] | undefined;

  if (effectiveSeed !== 0 && !options.bytecode && sourceType === "module") {
    // 只虚拟化部分函数时，只重命名候选函数体实际引用到的模块顶层绑定；
    // 无关的全局变量和其他未编译函数引用的名字保持原样。
    const probe = new AcornParserAdapter().parse(source, parseOptions);
    const probeFunctions = collectFunctions(probe.ast);
    const probeAnnotated = probeFunctions.filter(
      (fn) => resolveDirective(fn, probe.comments, source) === "virtualize",
    );
    const probeCandidates = selectTargetFunctions(
      probeFunctions,
      probeAnnotated,
      targetName,
      selection,
    );
    const { names: bindings, analysis: probeAnalysis } =
      collectTargetBindingNames(probe.ast, probeCandidates);
    if (bindings.size > 0) {
      // mangle 会改写源码，probe 的 AST 已失效，需重新 parse。
      source = mangleModuleBindings(source, {
        sourceType: "module",
        ecmaVersion: options.ecmaVersion ?? "latest",
        seed: effectiveSeed,
        bindings,
        parsed: { ast: probe.ast, analysis: probeAnalysis! },
      });
    } else {
      // source 未被修改，复用 probe 的 AST 与 comments，跳过下面的重复 parse。
      ast = probe.ast;
      comments = probe.comments;
    }
  }

  if (!ast) {
    const parsed = new AcornParserAdapter().parse(source, parseOptions);
    ast = parsed.ast;
    comments = parsed.comments;
  }

  // 一次遍历拿到全部宿主声明信息：顶层名、全部声明名、每个函数位置可见的绑定、
  // 以及全部函数节点列表。analyzeHostScopes 在同一遍历中已收集全部函数节点，
  // 无需再单独调用 collectFunctions 遍历 AST。
  const hostScopes = analyzeHostScopes(ast!);
  const functions = hostScopes.functions;
  const annotated = functions.filter(
    (fn) => resolveDirective(fn, comments!, source) === "virtualize",
  );

  let candidates: readonly FunctionLikeNode[] = selectTargetFunctions(
    functions,
    annotated,
    targetName,
    selection,
  );
  // 外部字节码只有一份，不能给多个函数复用。
  if (options.bytecode) candidates = candidates.slice(0, 1);

  // 没有可虚拟化的目标时，提前返回，避免无谓的宿主作用域分析与编译。
  if (candidates.length === 0) {
    return {
      code: source,
      diagnostics: [
        warning(
          "BYV102",
          selection === "annotated"
            ? "没有 @virtualize 标注的函数，已保持原生"
            : "没有可虚拟化的函数，已回退为原生代码",
        ),
      ],
      usedOpcodes: new Set<number>(),
    };
  }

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
      // 模块函数名直连：只有模块/IIFE 包装（顶层绑定不会被宿主改写）、源是 ES 模块、
      // 目标为顶层函数声明、对应名字在整份源码中从未被写入且宿主无动态代码时才启用。
      // 运行时把名字直接解析到模块内函数句柄，跳过宿主桥接包装器的调用往返。
      let directFunctions: Set<string> | undefined;
      if (
        sourceType === "module" &&
        options.moduleBody !== true &&
        !options.bytecode &&
        (options.hostBindings ?? "bridge") === "bridge" &&
        !hostScopes.hasDynamicCode
      ) {
        const direct = new Set<string>();
        for (const root of roots) {
          if (root.type !== "FunctionDeclaration") continue;
          const id = field(root, "id") as { name?: unknown } | null;
          const name = id && typeof id.name === "string" ? id.name : "";
          if (
            name !== "" &&
            hostBindingNames.has(name) &&
            !hostScopes.written.has(name) &&
            !hostScopes.imported.has(name)
          ) {
            direct.add(name);
          }
        }
        if (direct.size > 0) directFunctions = direct;
      }
      try {
        builds.push(
          ...buildAggregate(
            source,
            roots,
            options,
            ast!,
            usedNames,
            hostBindingNames,
            directFunctions,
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
            ast!,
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
    return { code: source, diagnostics, usedOpcodes: new Set<number>() };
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

  // 源码中是否已有 createRuntime 绑定（导入或变量声明）。
  // 如果有，就不自动插入 import { createRuntime }，避免与源码中的
  // 同名导入冲突。用户需要自己处理 createRuntime 的导入和 __byteveil
  // 变量的初始化。
  // 这里只能看顶层声明：`usedNames` 还包含未声明的全局引用，若拿它判断，
  // 源码只是引用宿主提供的 createRuntime 就会跳过初始化，产物直接跑不起来。
  const hasCreateRuntimeBinding = hostBindingNames.has("createRuntime");
  // 内嵌运行时自包含，不写外部 import；createRuntime 由前置的运行时定义。
  const injectRuntimeImport =
    runtime.mode === "import" && !hasCreateRuntimeBinding;
  // 源码只引用、未声明宿主提供的全局 createRuntime 时，注入同名 import 会遮蔽
  // 用户读的那个全局（例如 `const probe = createRuntime`）；换一个源码没引用的
  // 别名注入，产物用自己的工厂，用户引用保持原样。
  const runtimeFactory =
    injectRuntimeImport && hostScopes.globalReferences.has("createRuntime")
      ? reserveName("createRuntime", usedNames)
      : "createRuntime";
  const runtimeSpecifier = JSON.stringify(
    runtime.mode === "import"
      ? (runtime.specifier ?? "byteveil/runtime")
      : "byteveil/runtime",
  );
  const runtimeBinding =
    runtimeFactory === "createRuntime"
      ? "createRuntime"
      : `createRuntime: ${runtimeFactory}`;
  const importLine = injectRuntimeImport
    ? format === "commonjs"
      ? `const { ${runtimeBinding} } = require(${runtimeSpecifier});\n`
      : `import { createRuntime${
          runtimeFactory === "createRuntime" ? "" : ` as ${runtimeFactory}`
        } } from ${runtimeSpecifier};\n`
    : "";
  // 只为实际需要的宿主能力生成选项；多个目标共享同一个选项对象。
  // 辅助变量名按源码已有的顶层标识符派生，避免与用户声明撞名。
  const globalsNames =
    hostBindingMode === "bridge" ? bridgeNames : [...hostScopes.imported];
  const globalsVar =
    globalsNames.length > 0 ? reserveName("__bv_globals", usedNames) : "";
  const bridgeSeed = resolveSeed(options);
  // 自引用函数名（递归）的桥接只被读取。此时完整 accessor 样板里的 setter、
  // try/catch 与长诊断字符串都是纯体积开销，用不可配置的 getter 即可同时保持
  // 「读到当前绑定值」和 `delete name` 返回 false 的原生语义。
  // 要求全部桥接名都是目标函数名、未被写入、无 TDZ、且未启用键名编码。
  const selfNames = new Set(builds.map((b) => b.name));
  const lightweightBridge =
    hostBindingMode === "bridge" &&
    bridgeNames.length > 0 &&
    bridgeNames.every((name) => selfNames.has(name)) &&
    moduleBodyTdz === undefined &&
    bridgeSeed === 0 &&
    bridgeNames.every((name) => !hostScopes.written.has(name));
  const globalsInit =
    globalsVar === ""
      ? ""
      : hostBindingMode === "bridge"
        ? lightweightBridge
          ? buildReadonlyHostGlobals(globalsVar, globalsNames)
          : buildHostBridge(
              globalsVar,
              globalsNames,
              reserveName("__bv_bridge", usedNames),
              moduleBodyTdz,
              bridgeSeed,
              format === "module",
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

  // 宿主全局词法桥接：产物在同一 realm 静态声明访问器，运行时只回调它。
  // 这样宿主脚本顶层 let / const / class（不在全局对象上）无需 eval 即可读写，
  // 严格 CSP（no-unsafe-eval）下语义与原生一致。
  // 只桥接目标字节码真正当作全局名读取/写入的标识符（编译器 unresolved），
  // 不用 hostScopes.globalReferences：后者也收属性名，会无谓放大产物体积。
  const lexicalNames = [
    ...new Set(builds.flatMap((build) => [...build.unresolved])),
  ]
    .filter(
      (name) =>
        IDENTIFIER_RE.test(name) &&
        !RESERVED_WORDS.has(name) &&
        // 括号内 `arguments` 会解析到访问器自身的 arguments，不能当宿主全局名。
        name !== "arguments",
    )
    .sort();
  let lexicalDecl = "";
  if (lexicalNames.length > 0) {
    const bridge = reserveName("__bv_lex", usedNames);
    // 参数名也必须避开用户全局引用：否则访问器体里的同名标识符会解析到参数，
    // 而不是宿主绑定（例如用户代码引用自由变量 `v` / `w` 时）。
    const param = (base: string) => {
      let name = base;
      while (hostScopes.globalReferences.has(name)) name += "$";
      return name;
    };
    const pn = param("__bv_n");
    const pv = param("__bv_v");
    const pw = param("__bv_w");
    const cases = lexicalNames
      .map(
        (name) =>
          `case ${JSON.stringify(name)}:return ${pw}?(${name}=${pv}):${name};`,
      )
      .join("");
    lexicalDecl =
      `function ${bridge}(${pn},${pv},${pw}){switch(${pn}){${cases}}` +
      `throw new ReferenceError(${pn}+" is not defined");}\n`;
    runtimeOptions.push(`hostLexicalBridge:${bridge}`);
  }

  // 非严格 arguments 工厂：必须声明在包装 IIFE 之外的脚本作用域，
  // 才能拿到宿主原生 sloppy arguments exotic；module 恒严格，跳过并退回等价对象。
  let sloppyFactoryDecl = "";
  if (format !== "module") {
    const factory = reserveName("__bv_sloppy_args", usedNames);
    sloppyFactoryDecl = `function ${factory}(){return arguments;}\n`;
    runtimeOptions.push(`sloppyArgumentsFactory:${factory}`);
  }

  const runtimeOptionsName =
    runtimeOptions.length > 0 ? reserveName("__bv_opts", usedNames) : "";
  const runtimeOptionsLine = runtimeOptionsName
    ? `var ${runtimeOptionsName}={${runtimeOptions.join(", ")}};\n`
    : "";

  let inlinePrefix = "";
  let createRuntimeRef = runtimeFactory;
  if (runtime.mode === "inline") {
    // 运行时源码包含顶层声明（如 VM 执行器 `run`），直接前置会与产物中
    // 生成的包装函数同名并导致覆盖 / 递归。将运行时封装在独立作用域中，
    // 只把 createRuntime 暴露到产物作用域，避免名称冲突。
    // 这个变量也声明在用户模块里：源码引用同名全局时同样要避让。
    createRuntimeRef = reserveName("__bv_createRuntime", usedNames);
    // 运行时会被包进函数体，ESM 的 import / export 在那里是非法语法。
    // 按脚本语法实际解析（结果缓存复用），字符串里出现同形文本不会误判。
    const runtimeParseError = checkInlineRuntime(runtime.source);
    if (runtimeParseError) {
      throw new Error(
        'byteveil: runtime mode "inline" requires a script without import/export statements (bundle it with format: "iife" or "commonjs")',
        { cause: runtimeParseError },
      );
    }
    inlinePrefix = `${inlineRuntimeOpen(createRuntimeRef)}${runtime.source}${INLINE_RUNTIME_CLOSE}\n`;
  }

  // 同一份运行时实例只初始化一次：聚合模式下多个目标共享同一个实例。
  const instances = [...new Set(builds.map((b) => b.instance))];
  // 源码中已有 createRuntime 绑定时不写初始化行，避免与源码中的导入冲突；
  // 留一个稳定的标记，构建插件据此报错，不必去解析初始化行的形状。
  const initLines = hasCreateRuntimeBinding
    ? `${MISSING_RUNTIME_MARKER}\n// 用户需要自行提供 createRuntime 并初始化 __byteveil 变量\n`
    : instances
        .map(
          (instance) =>
            `var ${instance.runtimeVar}=${createRuntimeRef}(${toBytecodeLiteral(instance.bytes)}` +
            `${runtimeOptionsName ? `, ${runtimeOptionsName}` : ""});\n`,
        )
        .join("");
  // 产物头部标记：下游据此识别「已处理过」与运行时段起点。
  // 词法访问器放在内嵌运行时之后：inlineRuntimeRange 依赖 PRODUCT_MARKER
  // 紧邻运行时包装行，插入到它前面会破坏展示层的折叠定位。
  const runtimeSource = `${PRODUCT_MARKER}\n${inlinePrefix}${lexicalDecl}${importLine}${globalsInit}${runtimeOptionsLine}${initLines}`;
  const patched = applyEdits(
    source,
    builds.map((b) => b.edit),
  );
  // 移除源码中的虚拟化指令注释（@virtualize / @virtualize-file），避免在产物中
  // 暴露哪些函数/模块被选中虚拟化。只移除以指令开头的注释行，不误伤普通注释。
  const stripped = patched.replace(
    /\/\/[ \t]*@virtualize(?:-file)?[ \t]*(\r?\n|$)/g,
    "",
  );
  // commonjs 产物把剩余 ESM 声明转成 require / exports；源码本身按模块解析，
  // 这样 mangle 与 moduleBody 生成的导出契约在转换前已经固定。
  const body =
    format === "commonjs" && sourceType === "module"
      ? convertEsmToCommonJs(stripped, options.ecmaVersion)
      : stripped;
  const code = assembleOutput(runtimeSource, body, format, sloppyFactoryDecl);

  diagnostics.unshift(
    info("BYV100", `已虚拟化 ${builds.length} 个函数 (${format})`),
  );
  // 汇总所有目标的 Opcode 并集：按模块粒度生成精简运行时时需要，默认路径不读它。
  const usedOpcodes = new Set<number>();
  for (const build of builds) {
    for (const op of build.opcodes) usedOpcodes.add(op);
  }
  return { code, diagnostics, usedOpcodes };
}
