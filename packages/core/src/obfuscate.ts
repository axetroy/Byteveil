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
}

export interface ObfuscateResult {
  readonly code: string;
  readonly diagnostics: Diagnostic[];
}

function field(node: FunctionLikeNode, key: string): unknown {
  return (node as unknown as Record<string, unknown>)[key];
}

function paramNames(fn: FunctionLikeNode): string[] {
  const params = field(fn, "params");
  if (!Array.isArray(params)) return [];
  return params.map((param) => {
    const name = (param as { name?: unknown }).name;
    return typeof name === "string" ? name : "";
  });
}

/** 生成替换目标函数源码的 VM 调用包装器。 */
function makeWrapper(fn: FunctionLikeNode, functionId: number): string {
  const params = paramNames(fn);
  const args = params.join(", ");
  const call = `__byteveil.call(${functionId}, [${args}], this)`;

  if (fn.type === "FunctionDeclaration") {
    const name = functionName(fn);
    return `function ${name}(${params.join(", ")}) { return ${call}; }`;
  }
  if (fn.type === "FunctionExpression") {
    return `(function(${params.join(", ")}) { return ${call}; })`;
  }
  throw new Error("M3 暂不支持箭头函数虚拟化");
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
  const { module } = compileFunctionNode(target, 0);
  const base64 = toBase64(serialize(module));
  const runtimeSource = buildRuntime(base64);

  const wrapper = makeWrapper(target, 0);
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
