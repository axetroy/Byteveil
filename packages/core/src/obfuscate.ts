/**
 * 混淆入口：受限 JS → 字节码 → 依赖导入运行时的产物。
 *
 * 产物不内嵌运行时，而是引用 `createRuntime`（由使用方 import，或由构建插件自动插入）。
 * 支持 `fallback: "native"` 选择模式：在候选函数中挑选可成功编译者进行虚拟化，
 * 其余保持原生（源码不变）。默认 `fallback: "error"` 保持严格行为。
 */

import { resolveDirective } from "./frontend/ast/directives.js";
import { collectFunctions } from "./frontend/ast/visitor.js";
import type { Diagnostic } from "./diagnostics/diagnostic.js";
import { info, warning } from "./diagnostics/diagnostic.js";
import {
  applyEdits,
  type SourceEdit,
} from "./backend/output/source-patcher.js";
import {
  assembleOutput,
  INLINE_RUNTIME_CLOSE,
  INLINE_RUNTIME_OPEN,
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
import { collectRuntimeFeatures, emptyRuntimeFeatures } from "./features.js";
import type { RuntimeFeatureSet } from "./features.js";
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
   * 运行时模块标识符，仅用于 `emitRuntimeImport` 与构建插件自动插入 import。
   * 设置后不再按特性集合推导入口。
   * @default undefined（按产物特性选择 `byteveil/runtime` 或 `byteveil/runtime/core`）
   */
  runtimeSpecifier?: string;
  /**
   * 是否在产物头部写入 `import { createRuntime } from …`。
   * 构建插件自行注入 import，会忽略该选项。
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
  /** 产物实际需要的运行时特性（供插件选择精简运行时入口）。 */
  readonly runtimeFeatures: RuntimeFeatureSet;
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

/** 收集 import 本地绑定名。 */
function collectImportedNames(ast: {
  readonly body: readonly unknown[];
}): string[] {
  const names: string[] = [];
  for (const item of ast.body) {
    const node = item as { type?: string; specifiers?: unknown };
    if (node.type !== "ImportDeclaration") continue;
    if (!Array.isArray(node.specifiers)) continue;
    for (const spec of node.specifiers) {
      const local = (spec as { local?: { name?: unknown } }).local;
      if (local && typeof local.name === "string") names.push(local.name);
    }
  }
  return names;
}

/** 生成把导入绑定注入 VM 全局对象的初始化代码。 */
function buildGlobalsInit(ast: { readonly body: readonly unknown[] }): string {
  const names = collectImportedNames(ast);
  if (names.length === 0) return "";
  const lines = names.map(
    (name) => `__bv_globals[${JSON.stringify(name)}] = ${name};`,
  );
  return `var __bv_globals = Object.create(globalThis);\n${lines.join("\n")}\n`;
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

/** 单个目标函数的构建结果（尚未拼装成最终产物）。 */
/** 一份运行时实例：一个变量名 + 一坨载荷。多目标聚合时被共享。 */
interface RuntimeInstance {
  readonly runtimeVar: string;
  readonly bytes: Uint8Array;
}

interface TargetBuild {
  readonly name: string;
  readonly edit: SourceEdit;
  /** 该目标的包装器调用哪份运行时实例。 */
  readonly instance: RuntimeInstance;
  readonly usesImportMeta: boolean;
  readonly usesImportFn: boolean;
  readonly features: RuntimeFeatureSet;
}

/**
 * 收集源码顶层声明的标识符，用于避免运行时变量名（__byteveil, __byteveil1...）
 * 与源码中已有的变量名冲突。
 *
 * 收集：
 * - VariableDeclaration（var/let/const）的标识符与解构模式中的绑定
 * - FunctionDeclaration 的函数名
 * - ClassDeclaration 的类名
 * - ImportDeclaration / ExportNamedDeclaration 的本地绑定名
 * - ExportDefaultDeclaration 的默认导出名（函数/类）
 */
function collectTopLevelBindings(ast: ProgramNode): Set<string> {
  const names = new Set<string>();

  for (const stmt of ast.body) {
    const node = asNode(stmt);
    if (!node) continue;

    switch (node.type) {
      case "VariableDeclaration": {
        const declarations = field(node, "declarations");
        if (Array.isArray(declarations)) {
          for (const decl of declarations) {
            const d = asNode(decl);
            if (!d) continue;
            const id = asNode(field(d, "id"));
            if (id) collectBindingNames(id, names);
          }
        }
        break;
      }

      case "FunctionDeclaration": {
        const id = asNode(field(node, "id"));
        if (id && id.type === "Identifier") {
          names.add(String(field(id, "name")));
        }
        break;
      }

      case "ClassDeclaration": {
        const id = asNode(field(node, "id"));
        if (id && id.type === "Identifier") {
          names.add(String(field(id, "name")));
        }
        break;
      }

      case "ImportDeclaration": {
        const specifiers = field(node, "specifiers");
        if (Array.isArray(specifiers)) {
          for (const spec of specifiers) {
            const s = asNode(spec);
            if (s) {
              const local = asNode(field(s, "local"));
              if (local && local.type === "Identifier") {
                names.add(String(field(local, "name")));
              }
            }
          }
        }
        break;
      }

      case "ExportNamedDeclaration": {
        // export { x } from '...' 或 export { x } ...
        const specifiers = field(node, "specifiers");
        if (Array.isArray(specifiers)) {
          for (const spec of specifiers) {
            const s = asNode(spec);
            if (s) {
              const local = asNode(field(s, "local"));
              if (local && local.type === "Identifier") {
                names.add(String(field(local, "name")));
              }
            }
          }
        }
        // export { x } from '...' 的声明部分（如果有）
        const declaration = asNode(field(node, "declaration"));
        if (declaration) {
          if (declaration.type === "VariableDeclaration") {
            const declarations = field(declaration, "declarations");
            if (Array.isArray(declarations)) {
              for (const decl of declarations) {
                const dd = asNode(decl);
                if (!dd) continue;
                const id = asNode(field(dd, "id"));
                if (id) collectBindingNames(id, names);
              }
            }
          } else if (declaration.type === "FunctionDeclaration") {
            const id = asNode(field(declaration, "id"));
            if (id && id.type === "Identifier") {
              names.add(String(field(id, "name")));
            }
          } else if (declaration.type === "ClassDeclaration") {
            const id = asNode(field(declaration, "id"));
            if (id && id.type === "Identifier") {
              names.add(String(field(id, "name")));
            }
          }
        }
        break;
      }

      case "ExportDefaultDeclaration": {
        const declaration = asNode(field(node, "declaration"));
        if (declaration && declaration.type === "FunctionDeclaration") {
          const id = asNode(field(declaration, "id"));
          if (id && id.type === "Identifier") {
            names.add(String(field(id, "name")));
          }
        } else if (declaration && declaration.type === "ClassDeclaration") {
          const id = asNode(field(declaration, "id"));
          if (id && id.type === "Identifier") {
            names.add(String(field(id, "name")));
          }
        }
        break;
      }

      default:
        break;
    }
  }

  return names;
}

/**
 * 递归收集绑定模式中的标识符（支持解构模式）。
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

/** 为目标函数编译字节码并生成包装器 + 运行时初始化行。 */
function buildTarget(
  source: string,
  target: FunctionLikeNode,
  options: ObfuscateOptions,
  ast: ProgramNode,
  index: number,
  usedNames: Set<string>,
): TargetBuild {
  const name = functionName(target);
  let bytes: Uint8Array;
  let module: BytecodeModule;
  let strict = false;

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
    );
    module = compiled.module;
    strict = compiled.ir.strict;
    bytes = serializeModule(module, options);
  }

  const features = collectRuntimeFeatures(module);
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
    edit: { start: target.start, end: target.end, replacement: wrapper },
    instance: { runtimeVar, bytes },
    usesImportMeta: used.has(OP.LOAD_IMPORT_META),
    usesImportFn: used.has(OP.DYNAMIC_IMPORT),
    features,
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
): TargetBuild[] {
  const compiled = compileFunctionNodes(
    targets,
    hasUseStrictDirective(ast),
    options.globalCode === true,
  );
  const bytes = serializeModule(compiled.module, options);
  const features = collectRuntimeFeatures(compiled.module);
  const used = collectUsedOpcodes(compiled.module);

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
      edit: { start: target.start, end: target.end, replacement: wrapper },
      instance,
      usesImportMeta: used.has(OP.LOAD_IMPORT_META),
      usesImportFn: used.has(OP.DYNAMIC_IMPORT),
      features,
    };
  });
}

/** 合并多个目标的特性集合（任一目标需要即视为需要）。 */
function unionFeatures(builds: readonly TargetBuild[]): RuntimeFeatureSet {
  const result = emptyRuntimeFeatures();
  for (const build of builds) {
    for (const key of Object.keys(result) as (keyof RuntimeFeatureSet)[]) {
      if (build.features[key]) result[key] = true;
    }
  }
  return result;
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
  // 收集源码顶层标识符，避免运行时变量名与用户代码冲突。
  const usedNames = collectTopLevelBindings(ast);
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
        builds.push(...buildAggregate(source, roots, options, ast, usedNames));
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
          buildTarget(source, target, options, ast, builds.length, usedNames),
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

  if (builds.length === 0) {
    diagnostics.push(
      warning(
        "BYV102",
        selection === "annotated"
          ? "没有 @virtualize 标注的函数，已保持原生"
          : "没有可虚拟化的函数，已回退为原生代码",
      ),
    );
    return {
      code: source,
      diagnostics,
      runtimeFeatures: emptyRuntimeFeatures(),
    };
  }

  const runtimeFeatures = unionFeatures(builds);
  const format = options.format ?? "module";
  if (options.emitRuntimeImport === true && format !== "module") {
    throw new Error(
      "byteveil: emitRuntimeImport requires format=module (imports are not valid in iife/script)",
    );
  }

  const needsFullRuntime = (
    Object.keys(runtimeFeatures) as (keyof RuntimeFeatureSet)[]
  ).some((key) => runtimeFeatures[key]);
  // 源码中是否已有 createRuntime 绑定（导入或变量声明）。
  // 如果有，就不自动插入 import { createRuntime }，避免与源码中的
  // 同名导入冲突。用户需要自己处理 createRuntime 的导入和 __byteveil
  // 变量的初始化。
  const hasCreateRuntimeBinding = usedNames.has("createRuntime");
  // inlineRuntime 时产物自包含运行时，不再写入外部 import；
  // 运行时源码会直接前置到产物中，createRuntime 由产物自身定义。
  const importLine =
    options.inlineRuntime === true
      ? ""
      : options.emitRuntimeImport === true && !hasCreateRuntimeBinding
        ? `import { createRuntime } from ${JSON.stringify(
            options.runtimeSpecifier ??
              (needsFullRuntime ? "byteveil/runtime" : "byteveil/runtime/core"),
          )};\n`
        : "";
  // 只为实际需要的宿主能力生成选项；多个目标共享同一个选项对象。
  const globalsInit = buildGlobalsInit(ast);
  const runtimeOptions: string[] = [];
  if (globalsInit) runtimeOptions.push("globals:__bv_globals");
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
  const runtimeOptionsName = runtimeOptions.length > 0 ? "__bv_opts" : "";
  const runtimeOptionsLine = runtimeOptionsName
    ? `var ${runtimeOptionsName}={${runtimeOptions.join(", ")}};\n`
    : "";

  let inlinePrefix = "";
  let createRuntimeRef = "createRuntime";
  if (options.inlineRuntime === true) {
    if (typeof options.runtimeSource !== "string") {
      throw new Error(
        "byteveil: inlineRuntime requires a runtimeSource string (bundled runtime script)",
      );
    }
    // 运行时源码包含顶层声明（如 VM 执行器 `run`），直接前置会与产物中
    // 生成的包装函数同名并导致覆盖 / 递归。将运行时封装在独立作用域中，
    // 只把 createRuntime 暴露到产物作用域，避免名称冲突。
    const stripped = stripExportStatements(options.runtimeSource);
    inlinePrefix = `${INLINE_RUNTIME_OPEN}${stripped}${INLINE_RUNTIME_CLOSE}\n`;
    createRuntimeRef = "__bv_createRuntime";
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
  return { code, diagnostics, runtimeFeatures };
}
