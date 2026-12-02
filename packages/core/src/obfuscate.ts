/**
 * M3 混淆入口：受限 JS → 字节码 → 自包含输出。
 *
 * 选择目标函数（注解 / 名称 / 第一个），编译为字节码，生成固定 VM Runtime，
 * 用 VM 调用包装器替换目标函数源码，最后拼装为自包含 .js。
 */

import { resolveDirective } from "./ast/directives.js";
import { collectFunctions } from "./ast/visitor.js";
import type { Diagnostic } from "./diagnostics/diagnostic.js";
import { info, warning } from "./diagnostics/diagnostic.js";
import { applyEdits } from "./output/source-patcher.js";
import {
  assembleOutput,
  buildRuntime,
  toBase64,
  type OutputFormat,
} from "./output/bundle.js";
import { serialize } from "./bytecode/serializer.js";
import { createOpcodeMap } from "./bytecode/opcode-map.js";
import {
  collectUsedOpcodes,
  permuteConstantPool,
} from "./bytecode/transform.js";
import { compileFunctionNode, functionName } from "./compile.js";
import { AcornParserAdapter } from "./parser/acorn-adapter.js";
import type {
  FunctionLikeNode,
  ParseOptions,
  SourceType,
} from "./parser/ast-types.js";

export interface ObfuscateOptions {
  sourceType?: SourceType;
  ecmaVersion?: ParseOptions["ecmaVersion"];
  /** 指定目标；缺省优先取第一个 @virtualize，其次第一个函数。 */
  functionName?: string;
  /** 输出格式，默认 iife。 */
  format?: OutputFormat;
  /** 随机种子：相同种子产生相同物理 Opcode 映射与常量布局，保证可复现构建。 */
  seed?: number;
  /** 混淆变换开关。 */
  obfuscation?: {
    /** 常量池布局扰动（需配合 seed）。 */
    constantPoolShuffle?: boolean;
    /** Runtime Feature 裁剪（仅保留用到的 Opcode 分支）。 */
    trimRuntime?: boolean;
  };
}

export interface ObfuscateResult {
  readonly code: string;
  readonly diagnostics: Diagnostic[];
}

function field(node: FunctionLikeNode, key: string): unknown {
  return (node as unknown as Record<string, unknown>)[key];
}

/** 取原始源码中的形参列表文本（保留默认 / rest / 解构写法）。 */
function paramListText(fn: FunctionLikeNode, source: string): string {
  const params = field(fn, "params");
  if (!Array.isArray(params) || params.length === 0) return "";
  const first = params[0] as { start: number };
  const last = params[params.length - 1] as { end: number };
  return source.slice(first.start, last.end);
}

/** 生成替换目标函数源码的 VM 调用包装器。 */
function makeWrapper(
  fn: FunctionLikeNode,
  functionId: number,
  source: string,
): string {
  const params = paramListText(fn, source);
  // 通过 arguments 转发全部实参，兼容默认 / rest / 解构参数。
  const call = `__byteveil.call(${functionId}, Array.prototype.slice.call(arguments), this)`;
  const id = field(fn, "id") as { name?: unknown } | null;
  const name = id && typeof id.name === "string" ? id.name : "";

  if (fn.type === "FunctionDeclaration") {
    // 匿名函数声明只可能出现在 `export default function () {}`。
    return `function ${name}(${params}) { return ${call}; }`;
  }
  if (fn.type === "FunctionExpression") {
    return `(function${name ? ` ${name}` : ""}(${params}) { return ${call}; })`;
  }
  throw new Error("M3 暂不支持箭头函数虚拟化");
}

/** 收集 import 声明的本地绑定名（作为 VM 可访问的宿主全局）。 */
function collectImportedNames(ast: {
  readonly body: readonly unknown[];
}): string[] {
  const names: string[] = [];
  for (const item of ast.body) {
    const node = item as { type?: string; specifiers?: unknown };
    if (node.type !== "ImportDeclaration") continue;
    const specifiers = node.specifiers;
    if (!Array.isArray(specifiers)) continue;
    for (const spec of specifiers) {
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

/** 选择目标函数。 */
function pickTarget(
  functions: FunctionLikeNode[],
  comments: Parameters<typeof resolveDirective>[1],
  source: string,
  functionNameOption?: string,
): FunctionLikeNode | undefined {
  if (functionNameOption) {
    return functions.find((fn) => functionName(fn) === functionNameOption);
  }
  const annotated = functions.find(
    (fn) => resolveDirective(fn, comments, source) === "virtualize",
  );
  return annotated ?? functions[0];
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
  const target = pickTarget(functions, comments, source, options.functionName);

  if (!target) {
    throw new Error(
      options.functionName
        ? `未找到函数: ${options.functionName}`
        : "源码中没有可虚拟化的函数",
    );
  }

  const name = functionName(target);
  let { module } = compileFunctionNode(target, 0);

  // 常量池布局扰动（需种子，保持语义）。
  if (options.obfuscation?.constantPoolShuffle && options.seed !== undefined) {
    module = permuteConstantPool(module, options.seed);
  }

  // Runtime Feature 裁剪：仅保留用到的 Opcode 分支。
  const used = options.obfuscation?.trimRuntime
    ? collectUsedOpcodes(module)
    : undefined;

  // 物理 Opcode 映射：仅在提供种子时启用随机化（相同种子可复现）。
  const map =
    options.seed !== undefined ? createOpcodeMap(options.seed) : undefined;
  const base64 = toBase64(serialize(module, map));
  const runtimeSource = buildRuntime(base64, buildGlobalsInit(ast), map, used);

  const wrapper = makeWrapper(target, 0, source);
  const patched = applyEdits(source, [
    { start: target.start, end: target.end, replacement: wrapper },
  ]);

  const format = options.format ?? "iife";
  const code = assembleOutput(runtimeSource, patched, format);

  const diagnostics: Diagnostic[] = [
    info("BYV100", `已虚拟化函数 ${name}（${format} 输出）`),
  ];
  if (
    !options.functionName &&
    resolveDirective(target, comments, source) !== "virtualize"
  ) {
    diagnostics.push(
      warning(
        "BYV101",
        `函数 ${name} 未标注 @virtualize，已作为默认目标虚拟化`,
      ),
    );
  }

  return { code, diagnostics };
}
