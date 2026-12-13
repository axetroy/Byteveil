/**
 * M2/M4 编译入口：受限 JS 函数 → 作用域分析 → IR → 字节码。
 *
 * 一个目标函数的嵌套函数（闭包）会被一并分析并编译进同一个模块，共享常量池与
 * 代码段；模块的函数 #0 即目标函数。
 */

import { ScopeAnalyzer } from "./analysis/scope.js";
import type { BindingId } from "./analysis/binding.js";
import { assertSupportedAst } from "./frontend/ast/check.js";
import { collectFunctions } from "./frontend/ast/visitor.js";
import { compileFunctionIRs } from "./backend/bytecode/compiler.js";
import type { BytecodeModule } from "./backend/bytecode/container.js";
import { IRBuilder } from "./ir/builder.js";
import { propagateConstants } from "./ir/constant-prop.js";
import { optimizeFunctionIR } from "./ir/optimizer.js";
import { relocateFunctionGroups } from "./ir/relocate.js";
import { shareLocalSlots } from "./ir/slots.js";
import type { FunctionIR } from "./ir/nodes.js";
import { verifyFunctionIR } from "./ir/verifier.js";
import { AcornParserAdapter } from "./frontend/parser/acorn-adapter.js";
import {
  field,
  type FunctionLikeNode,
  type Node,
  type ParseOptions,
  type ProgramNode,
  type SourceType,
} from "./frontend/parser/ast-types.js";

export interface CompileOptions {
  sourceType?: SourceType;
  ecmaVersion?: ParseOptions["ecmaVersion"];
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

/** 脚本级 "use strict" 指令：模块或函数体内的严格性由分析器另行处理。 */
export function hasUseStrictDirective(ast: ProgramNode): boolean {
  for (const stmt of ast.body) {
    if (stmt.type !== "ExpressionStatement") break;
    const expr = field(stmt, "expression") as Node | undefined;
    if (
      !expr ||
      expr.type !== "Literal" ||
      typeof field(expr, "value") !== "string"
    ) {
      break;
    }
    const raw = field(expr, "raw");
    if (raw === '"use strict"' || raw === "'use strict'") return true;
  }
  return false;
}

/** 单个虚拟化目标在模块中的落位信息。 */
export interface CompiledTarget {
  readonly name: string;
  /** 目标根函数在合并模块函数表中的下标（包装器据此调用）。 */
  readonly functionId: number;
  readonly strict: boolean;
  readonly ir: FunctionIR;
}

/** 多个目标合并编译的结果：一个模块、一份常量池、一张函数表。 */
export interface CompileGroupResult {
  readonly module: BytecodeModule;
  readonly targets: readonly CompiledTarget[];
}

/** 分析 + 降级 + 单函数优化，得到一个目标的全部函数 IR（含嵌套闭包）。 */
function lowerFunction(
  fn: FunctionLikeNode,
  strictContext: boolean,
  globalCode: boolean,
): { irs: FunctionIR[]; name: string } {
  // 先在解析器边界确认整棵子树（含嵌套闭包）都是编译器认识的节点类型：
  // 不支持的语法在这里就以 BYV105 报出准确区间，而不是等 IR builder 走到
  // 那一句才抛 `unsupported expression`。
  assertSupportedAst(fn);

  const analyzer = new ScopeAnalyzer();
  const root = analyzer.analyze(fn, strictContext, globalCode);

  const rawIrs: FunctionIR[] = analyzer.allFunctions.map((analyzed) => {
    const builder = new IRBuilder(analyzed, analyzed.fn);
    builder.compileBody();
    return builder.build();
  });

  // 被嵌套函数捕获的绑定可能被 `store-up` 随时改写，中端优化不能把它们当常量。
  const captured = new Set<BindingId>();
  for (const analyzed of analyzer.allFunctions) {
    for (const binding of analyzed.bindings.values()) {
      if (binding.captured) captured.add(binding.id);
    }
  }

  // 中端数据流（常量传播 / 死存储）→ 指令融合与精简 → 临时槽位复用。
  const irs = rawIrs
    .map((ir) => propagateConstants(ir, captured))
    .map(optimizeFunctionIR)
    .map(shareLocalSlots);
  for (const ir of irs) verifyFunctionIR(ir);

  return { irs, name: root.name };
}

/**
 * 把多个虚拟化目标（各自的函数树）编译进**同一个模块**。
 *
 * 各目标的编号都从 0 开始，直接拼起来会撞车，因此先用 `relocateFunctionGroups`
 * 把它们搬到互不重叠的命名空间。合并后常量池与函数表只有一份，运行时实例
 * 也只需要一个。
 */
export function compileFunctionNodes(
  fns: readonly FunctionLikeNode[],
  strictContext = false,
  globalCode = false,
): CompileGroupResult {
  const lowered = fns.map((fn) => lowerFunction(fn, strictContext, globalCode));
  const { irs, rootIds } = relocateFunctionGroups(lowered.map((l) => l.irs));

  // 全局 绑定 → 槽位 映射：既包含真实绑定（含祖先），也包含 IR 临时绑定。
  const slotMap = new Map<BindingId, number>();
  for (const ir of irs) {
    [...ir.params, ...ir.locals].forEach((binding, index) =>
      slotMap.set(binding, index),
    );
  }

  const module = compileFunctionIRs([...irs], slotMap);
  return {
    module,
    targets: lowered.map((loweredTarget, index) => ({
      name: loweredTarget.name,
      functionId: rootIds[index]!,
      strict: loweredTarget.irs[0]!.strict,
      ir: loweredTarget.irs[0]!,
    })),
  };
}

/** 编译一个函数节点及其嵌套闭包（供 compile 与 obfuscate 复用）。 */
export function compileFunctionNode(
  fn: FunctionLikeNode,
  _functionId = 0,
  strictContext = false,
  globalCode = false,
): CompileResult {
  const { module, targets } = compileFunctionNodes(
    [fn],
    strictContext,
    globalCode,
  );
  const target = targets[0]!;
  return { module, ir: target.ir, name: target.name };
}

/** 编译单个受限函数。遇到不支持语法时抛错（由上层决定回退策略）。 */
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

  return compileFunctionNode(target, 0, hasUseStrictDirective(ast));
}
