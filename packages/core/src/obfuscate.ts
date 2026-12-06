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
import { applyEdits } from "./backend/output/source-patcher.js";
import {
  assembleOutput,
  toUint8ArrayLiteral,
  type OutputFormat,
} from "./backend/output/bundle.js";
import { serialize } from "./backend/bytecode/serializer.js";
import { decode } from "./backend/bytecode/decoder.js";
import type { BytecodeModule } from "./backend/bytecode/container.js";
import {
  collectRuntimeFeatures,
  permuteConstantPool,
  type RuntimeFeatureSet,
} from "./backend/bytecode/transform.js";
import { compileFunctionNode, functionName } from "./compile.js";
import { AcornParserAdapter } from "./frontend/parser/acorn-adapter.js";
import {
  field,
  type FunctionLikeNode,
  type ParseOptions,
  type ProgramNode,
  type SourceType,
} from "./frontend/parser/ast-types.js";

export interface ObfuscateOptions {
  sourceType?: SourceType;
  ecmaVersion?: ParseOptions["ecmaVersion"];
  functionName?: string;
  format?: OutputFormat;
  seed?: number;
  /** 回退策略：native=保留原生；error=报错（默认）。 */
  fallback?: "native" | "error";
  /**
   * 运行时模块标识符（默认 "byteveil/runtime"）。
   * 仅用于 `output: "runtimeImport"` 或在插件中自动插入 import 时。
   */
  runtimeSpecifier?: string;
  /**
   * 是否在产物中写入运行时 import（默认 false：由使用方 import 或插件自动插入）。
   */
  emitRuntimeImport?: boolean;
  /** 直接提供已序列化字节码（插件 / 编程式），跳过源码编译。 */
  bytecode?: Uint8Array;
  /** 虚拟化入口函数编号（配合 bytecode 使用，默认 0）。 */
  functionId?: number;
  /** 是否对容器载荷使用 LZSS 压缩（默认关闭；仅在确实变小时采用）。 */
  compression?: boolean;
  obfuscation?: {
    constantPoolShuffle?: boolean;
  };
}

export interface ObfuscateResult {
  readonly code: string;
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
): string {
  const params = paramListText(fn, source);
  const call = `__byteveil.call(${functionId}, Array.prototype.slice.call(arguments), this)`;
  const id = field(fn, "id") as { name?: unknown } | null;
  const name = id && typeof id.name === "string" ? id.name : "";

  if (fn.type === "FunctionDeclaration") {
    return `function ${name}(${params}) { return ${call}; }`;
  }
  if (fn.type === "FunctionExpression") {
    return `(function${name ? ` ${name}` : ""}(${params}) { return ${call}; })`;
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

/** 用给定目标构建产物（不内嵌运行时，引用 createRuntime）。 */
function buildWithTarget(
  source: string,
  target: FunctionLikeNode,
  options: ObfuscateOptions,
  ast: ProgramNode,
): ObfuscateResult {
  const name = functionName(target);
  let bytes: Uint8Array;
  let module: BytecodeModule;

  if (options.bytecode) {
    // 外部字节码（插件 / 编程式）：直接使用，不再编译。
    bytes = options.bytecode;
    module = decode(bytes);
  } else {
    module = compileFunctionNode(target, 0).module;
    if (
      options.obfuscation?.constantPoolShuffle &&
      options.seed !== undefined
    ) {
      module = permuteConstantPool(module, options.seed);
    }
    // Opcode 随机化种子随容器一起下发，运行时据此还原物理→逻辑映射。
    module = { ...module, seed: options.seed ?? 0 };
    bytes = serialize(module, { compression: options.compression === true });
  }

  const runtimeFeatures = collectRuntimeFeatures(module);

  const format = options.format ?? "iife";
  if (options.emitRuntimeImport === true && format !== "module") {
    throw new Error(
      "byteveil: emitRuntimeImport requires format=module (imports are not valid in iife/script)",
    );
  }

  const importLine =
    options.emitRuntimeImport === true
      ? `import { createRuntime } from ${JSON.stringify(
          options.runtimeSpecifier ??
            (runtimeFeatures.classes
              ? "byteveil/runtime"
              : "byteveil/runtime/core"),
        )};\n`
      : "";
  const runtimeSource =
    importLine +
    buildGlobalsInit(ast) +
    `var __byteveil=createRuntime(${toUint8ArrayLiteral(bytes)}, { globals: typeof __bv_globals!=="undefined"?__bv_globals:undefined, importMeta: typeof __bv_import_meta!=="undefined"?__bv_import_meta:undefined, importFn: typeof __bv_import_fn!=="undefined"?__bv_import_fn:undefined });\n`;

  const wrapper = makeWrapper(target, options.functionId ?? 0, source);
  const patched = applyEdits(source, [
    { start: target.start, end: target.end, replacement: wrapper },
  ]);
  const code = assembleOutput(runtimeSource, patched, format);

  return {
    code,
    diagnostics: [info("BYV100", `已虚拟化函数: ${name} (${format})`)],
    runtimeFeatures,
  };
}

/** 混淆入口。 */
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

  const candidates = options.functionName
    ? functions.filter((fn) => functionName(fn) === options.functionName)
    : annotated.length > 0
      ? annotated
      : functions;

  const fallback = options.fallback ?? "error";
  const errors: unknown[] = [];

  for (const target of candidates) {
    try {
      return buildWithTarget(source, target, options, ast);
    } catch (err) {
      errors.push(err);
      if (fallback === "error") throw err;
    }
  }

  if (fallback === "native") {
    return {
      code: source,
      diagnostics: [warning("BYV102", "没有可虚拟化的函数，已回退为原生代码")],
      runtimeFeatures: { classes: false, iterators: false, methods: false },
    };
  }

  throw errors[0] ?? new Error("没有可编译的函数");
}
