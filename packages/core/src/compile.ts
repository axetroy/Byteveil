/**
 * M2 编译入口：受限 JS 函数 → IR → 字节码。
 *
 * 流程：解析 → 选择目标函数 → 作用域分析 → 降级为 IR → 验证 → 编译为字节码。
 * 返回的字节码模块可直接交给 M1 的解释器执行，用于差分测试。
 */

import { ScopeAnalyzer } from "./analysis/scope.js";
import { collectFunctions } from "./ast/visitor.js";
import { compileIR } from "./bytecode/compiler.js";
import type { BytecodeModule } from "./bytecode/container.js";
import { IRBuilder } from "./ir/builder.js";
import type { FunctionIR } from "./ir/nodes.js";
import { verifyFunctionIR } from "./ir/verifier.js";
import { AcornParserAdapter } from "./parser/acorn-adapter.js";
import type {
  FunctionLikeNode,
  ParseOptions,
  SourceType,
} from "./parser/ast-types.js";

export interface CompileOptions {
  sourceType?: SourceType;
  ecmaVersion?: ParseOptions["ecmaVersion"];
  /** 指定要编译的函数名。 */
  functionName?: string;
}

export interface CompileResult {
  readonly module: BytecodeModule;
  readonly ir: FunctionIR;
  readonly name: string;
}

export function functionName(fn: FunctionLikeNode): string {
  const id = fn.id as { name?: unknown } | null;
  return id && typeof id.name === "string" ? id.name : "<anonymous>";
}

/** 编译一个已解析的函数节点（供 compile 与 obfuscate 复用，避免重复解析）。 */
export function compileFunctionNode(
  fn: FunctionLikeNode,
  functionId = 0,
): CompileResult {
  const name = functionName(fn);
  const analyzed = new ScopeAnalyzer().analyze(fn);

  const builder = new IRBuilder(analyzed, fn, functionId, name);
  builder.compileBody();
  const ir = builder.build();

  verifyFunctionIR(ir);
  const module = compileIR(ir);

  return { module, ir, name };
}

/** 编译单个受限函数。遇到不支持的语法时抛出错误（由上层决定回退策略）。 */
export function compile(
  source: string,
  options: CompileOptions = {},
): CompileResult {
  const parseOptions: ParseOptions = {
    sourceType: options.sourceType ?? "module",
    ecmaVersion: options.ecmaVersion ?? "latest",
    preserveComments: true,
  };

  const { ast } = new AcornParserAdapter().parse(source, parseOptions);
  const functions = collectFunctions(ast);

  const target = options.functionName
    ? functions.find((fn) => functionName(fn) === options.functionName)
    : functions[0];

  if (!target) {
    throw new Error(
      options.functionName
        ? `未找到函数: ${options.functionName}`
        : "源码中没有可编译的函数",
    );
  }

  return compileFunctionNode(target, 0);
}
