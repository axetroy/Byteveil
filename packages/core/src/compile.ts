/**
 * M2/M4 编译入口：受限 JS 函数 → 作用域分析 → IR → 字节码。
 *
 * 一个目标函数的嵌套函数（闭包）会被一并分析并编译进同一个模块，共享常量池与
 * 代码段；模块的函数 #0 即目标函数。
 */

import { ScopeAnalyzer } from "./analysis/scope.js";
import type { BindingId } from "./analysis/binding.js";
import { assertSupportedAndNoDynamicCode } from "./analysis/dynamic-code.js";
import { collectFunctions } from "./frontend/ast/visitor.js";
import { compileFunctionIRs } from "./bytecode/compiler.js";
import type { BytecodeModule } from "./bytecode/container.js";
import { IRBuilder } from "./ir/builder.js";
import { propagateConstants } from "./ir/constant-prop.js";
import { optimizeFunctionIR } from "./ir/optimizer.js";
import { inlineSelfCalls, eliminateTailSelfCalls } from "./ir/self-inline.js";
import { inlineTrivialFunctions } from "./ir/trivial-inline.js";
import { devirtualizeClassMethods } from "./ir/devirtualize-class-methods.js";
import { scalarizeLocalAggregates } from "./ir/aggregate.js";
import { scalarizeNewInstances } from "./ir/scalarize-new.js";
import { relocateFunctionGroups } from "./ir/relocate.js";
import { pruneUnreachableFunctions } from "./ir/prune.js";
import { proveIteratorNextSlots, shareLocalSlots } from "./ir/slots.js";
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
  /**
   * 目标函数树之外、但在同一作用域里可见的声明名（模块顶层绑定）。
   *
   * 产物层替这些名字建桥接后，`delete name` 仍要返回 false（原生解析到绑定
   * 而非属性）。拿到整份源码的调用方（`obfuscate`）负责传入；直接编译单个
   * 函数时不知道宿主作用域，省略即可。
   */
  hostBindings?: ReadonlySet<string>;
}

export interface CompileResult {
  readonly module: BytecodeModule;
  readonly ir: FunctionIR;
  readonly name: string;
  /**
   * 目标函数树里未在 VM 作用域内解析的标识符名（`references` 里值为 `null`）。
   *
   * IR 会把它们编译成 `load-global`，但此时还看不出它们是宿主作用域里的局部
   * 绑定还是真正的全局：只有产物层（持有整份源码）能判断并决定是否桥接。
   */
  readonly unresolved: ReadonlySet<string>;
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
  /** 所有目标未解析标识符名的并集，语义同 {@link CompileResult.unresolved}。 */
  readonly unresolved: ReadonlySet<string>;
}

/** IR 结构相等判断：只用于判断中端优化是否还在产生变化。 */
function irEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags;
  }
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!irEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  for (const key of ak) {
    if (!Object.hasOwn(bRecord, key)) return false;
    if (!irEqual(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

/** 常量传播与窥孔融合交替执行直到收敛（上限防异常形态下无限循环）。 */
function optimizeToFixedPoint(
  ir: FunctionIR,
  captured: ReadonlySet<BindingId>,
): FunctionIR {
  let current = ir;
  for (let round = 0; round < 8; round++) {
    const next = optimizeFunctionIR(
      propagateConstants(current, captured),
      captured,
    );
    if (irEqual(current, next)) break;
    current = next;
  }
  return current;
}

/** 分析 + 降级 + 单函数优化，得到一个目标的全部函数 IR（含嵌套闭包）。 */
function lowerFunction(
  fn: FunctionLikeNode,
  strictContext: boolean,
  globalCode: boolean,
  hostBindings?: ReadonlySet<string>,
  allowSelfInline = false,
): { irs: FunctionIR[]; name: string; unresolved: Set<string> } {
  // 先在解析器边界确认整棵子树（含嵌套闭包）都是编译器认识的节点类型：
  // 不支持的语法在这里就以 BYV105 报出准确区间，而不是等 IR builder 走到
  // 那一句才抛 `unsupported expression`。
  // 一次遍历同时完成「不支持语法」与「动态代码检查」；原先分别在
  // assertSupportedAst 与 ScopeAnalyzer.analyze 里各扫一遍同一棵子树。
  assertSupportedAndNoDynamicCode(fn);

  const analyzer = new ScopeAnalyzer();
  const root = analyzer.analyze(fn, strictContext, globalCode);

  // 收集未解析名：读取、`typeof` 与隐式全局赋值都由同一份引用驱动，
  // 所以这里覆盖三条路径。名字集合交给产物层做「宿主绑定 vs 真全局」判定。
  const unresolved = new Set<string>();
  for (const analyzed of analyzer.allFunctions) {
    for (const [node, resolved] of analyzed.references) {
      if (resolved !== null) continue;
      if (node.type !== "Identifier") continue;
      unresolved.add(String(field(node, "name")));
    }
  }

  const rawIrs: FunctionIR[] = analyzer.allFunctions.map((analyzed) => {
    const builder = new IRBuilder(analyzed, analyzed.fn, hostBindings);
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
  // 传播与融合互为输入：折叠会暴露新的常量邻接，融合又会暴露新的可折形状。
  // 迭代到 IR 指纹不再变化为止（上限防止异常形态下无限循环）。
  let optimized = rawIrs.map((ir) => scalarizeLocalAggregates(ir, captured));
  // 在循环计划融合之前先展开一次小函数调用：调用点若位于简单计数循环体内，
  // 融合会把整个循环压成 `loop-plan`，之后内联就看不到这些调用。
  optimized = optimized.map((ir) =>
    inlineTrivialFunctions(ir, optimized, captured),
  );
  // 类方法虚调用消除提前一轮：getter/setter 读写若落在简单计数循环体内，
  // 必须在循环计划融合前完成，否则会被压进 loop-plan 而无法识别。
  optimized = optimized.map((ir) =>
    devirtualizeClassMethods(ir, optimized, captured),
  );
  optimized = optimized.map((ir) => optimizeToFixedPoint(ir, captured));
  if (allowSelfInline) {
    // 尾递归消除：把尾位置的直接自调用转成跳回入口块的循环，避免帧创建。
    optimized = optimized.map((ir) =>
      ir.id === 0
        ? optimizeToFixedPoint(eliminateTailSelfCalls(ir), captured)
        : ir,
    );
    // 自递归小函数一层内联后再跑一轮中端优化：常量实参可折叠被调函数内的
    // 常量分支，内联体里的循环等形状也会继续参与融合。
    optimized = optimized.map((ir) =>
      ir.id === 0 ? optimizeToFixedPoint(inlineSelfCalls(ir), captured) : ir,
    );
  }
  // 通用小函数内联：把单块单 return 的 const 绑定函数在调用点展开，
  // 再跑一轮中端优化把暴露的常量邻接折叠掉。迭代到 IR 不再变化。
  for (let round = 0; round < 3; round++) {
    const before = optimized;
    const inlined = optimized.map((ir) =>
      inlineTrivialFunctions(ir, optimized, captured),
    );
    const refolded = inlined.map((ir) => optimizeToFixedPoint(ir, captured));
    if (refolded.every((ir, i) => irEqual(ir, before[i]))) break;
    optimized = refolded;
  }
  // 类方法虚调用消除：对可证明为某类实例的局部绑定，把小方法在调用点展开。
  for (let round = 0; round < 3; round++) {
    const before = optimized;
    const devirted = optimized.map((ir) =>
      devirtualizeClassMethods(ir, optimized, captured),
    );
    const scalarized = devirted.map((ir) =>
      scalarizeNewInstances(ir, devirted, captured),
    );
    const refolded = scalarized.map((ir) => optimizeToFixedPoint(ir, captured));
    if (refolded.every((ir, i) => irEqual(ir, before[i]))) break;
    optimized = refolded;
  }
  optimized = optimized
    .map((ir) => proveIteratorNextSlots(ir, captured))
    .map(shareLocalSlots);
  // 只保留从根函数沿闭包 / 类引用可达的函数；不可达函数不进入函数表与常量池。
  const irs = pruneUnreachableFunctions(optimized, root.id);
  for (const ir of irs) verifyFunctionIR(ir);

  return { irs, name: root.name, unresolved };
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
  hostBindings?: ReadonlySet<string>,
  directFunctions?: ReadonlySet<string>,
): CompileGroupResult {
  // 仅单目标编译时入口函数（模块函数 #0）才是 LOAD_ENTRY_FUNC / 自调用守卫的
  // 目标；多目标合并时各目标编号会被重定位，跳过自递归内联。
  const allowSelfInline = fns.length === 1;
  const lowered = fns.map((fn) =>
    lowerFunction(fn, strictContext, globalCode, hostBindings, allowSelfInline),
  );
  const { irs, rootIds } = relocateFunctionGroups(lowered.map((l) => l.irs));

  // 全局 绑定 → 槽位 映射：既包含真实绑定（含祖先），也包含 IR 临时绑定。
  const slotMap = new Map<BindingId, number>();
  for (const ir of irs) {
    [...ir.params, ...ir.locals].forEach((binding, index) =>
      slotMap.set(binding, index),
    );
  }

  // 只有编译产物保证其名字绑定不可被宿主改写时，调用方才会传入 directFunctions；
  // 这里只给对应的顶层函数声明根打上「模块函数名可直达」标记，供运行时把名字
  // 直接解析为模块内函数句柄，跳过宿主桥接包装器。
  const directRootFids = new Set<number>();
  if (directFunctions !== undefined && directFunctions.size > 0) {
    for (let i = 0; i < fns.length; i++) {
      const fn = fns[i]!;
      if (fn.type !== "FunctionDeclaration") continue;
      const id = field(fn, "id") as { name?: unknown } | null;
      const name = id && typeof id.name === "string" ? id.name : "";
      if (name !== "" && directFunctions.has(name)) {
        directRootFids.add(rootIds[i]!);
      }
    }
  }

  const module = compileFunctionIRs([...irs], slotMap, directRootFids);
  const unresolved = new Set<string>();
  for (const loweredTarget of lowered) {
    for (const name of loweredTarget.unresolved) unresolved.add(name);
  }
  return {
    module,
    unresolved,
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
  hostBindings?: ReadonlySet<string>,
): CompileResult {
  const { module, targets, unresolved } = compileFunctionNodes(
    [fn],
    strictContext,
    globalCode,
    hostBindings,
  );
  const target = targets[0]!;
  return { module, ir: target.ir, name: target.name, unresolved };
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

  return compileFunctionNode(
    target,
    0,
    hasUseStrictDirective(ast),
    false,
    options.hostBindings,
  );
}
