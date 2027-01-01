/**
 * 进阶入口：编译器各层的构件，供测试、工具与自己搭流水线的使用方。
 *
 * 主入口（`byteveil` / `@byteveil/core`）只保留稳定 API：混淆、编译、运行时、
 * 诊断、字节码容器与反汇编。IR、字节码构建器、执行桥接这些实现细节放在这里，
 * 升级时可以改动，不承诺兼容。导入写法：`@byteveil/core/advanced`。
 */

// —— 前端：语法检查、节点断言与指令注释 ——
export {
  SUPPORTED_NODE_TYPES,
  assertSupportedAst,
  findUnsupportedNode,
  unsupportedSyntaxDiagnostic,
} from "./frontend/ast/check.js";
export type { UnsupportedNode } from "./frontend/ast/check.js";
export { isFunctionNode, isNode } from "./frontend/parser/ast-types.js";
export {
  asExpression,
  asFunction,
  asPattern,
  asStatement,
} from "./frontend/ast/nodes.js";
export { resolveDirective } from "./frontend/ast/directives.js";
export type { DirectiveKind } from "./frontend/ast/directives.js";

// —— 分析：作用域树与资格判定 ——
export { checkEligibility } from "./analysis/eligibility.js";
export type { EligibilityResult } from "./analysis/eligibility.js";
export { DynamicCodeError } from "./analysis/dynamic-code.js";
export { ScopeAnalyzer } from "./analysis/scope.js";
export type { AnalyzedFunction, Scope, ScopeKind } from "./analysis/scope.js";
export type {
  Binding,
  BindingId,
  BindingKind,
  ScopeId,
} from "./analysis/binding.js";

// —— 中端：IR 构建、优化与验证 ——
export { IRBuilder } from "./ir/builder.js";
export { fuseConstantBinary } from "./ir/optimizer.js";
export { devirtualizeClassMethods } from "./ir/devirtualize-class-methods.js";
export { verifyFunctionIR, collectUninitializedReads } from "./ir/verifier.js";
export type { UninitializedRead } from "./ir/verifier.js";
export type {
  BasicBlock,
  BinaryOperator,
  BlockId,
  FunctionIR,
  IRInstruction,
  Terminator,
  UnaryOperator,
} from "./ir/nodes.js";
export { compileIR, compileFunctionIRs } from "./bytecode/compiler.js";
export {
  LOOP_PLAN_ACCUM_CONST,
  LOOP_PLAN_ACCUM_INDEX,
  LOOP_PLAN_ACCUM_LOCAL,
  LOOP_PLAN_ACCUM_LOCAL_ARITH,
  LOOP_PLAN_ACCUM_LOCAL_CONST,
  LOOP_PLAN_ACCUM_LOCAL_MUL_CONST,
  LOOP_PLAN_ARRAY_FOR_OF,
  LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE,
  LOOP_PLAN_ARRAY_FOR_OF_PROGRAM,
  LOOP_PLAN_FOR_IN,
  LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE,
  LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM,
  LOOP_PLAN_ITERATOR_FOR_OF,
  LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE,
  LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM,
  LOOP_PLAN_PROGRAM,
} from "./bytecode/loop-plan.js";
export { relocateFunctionGroups } from "./ir/relocate.js";
export type { RelocationResult } from "./ir/relocate.js";
export {
  buildClassMethodTable,
  lookupClassMethod,
} from "./ir/class-method-table.js";
export type { ClassMethodTable } from "./ir/class-method-table.js";

// —— 后端：字节码构建、Opcode 映射与补丁 ——
export { BytecodeBuilder } from "./bytecode/builder.js";
export type { BeginFunctionOptions } from "./bytecode/builder.js";
export { createOpcodeMap } from "./bytecode/opcode-map.js";
export type { OpcodeMap } from "./bytecode/opcode-map.js";
export {
  permuteConstantPool,
  collectUsedOpcodes,
} from "./bytecode/transform.js";
export { applyEdits } from "./backend/output/source-patcher.js";
export type { SourceEdit } from "./backend/output/source-patcher.js";

// —— 执行桥接：把编译结果直接跑在 VM 上 ——
export type { Cell, EnvironmentRecord } from "./runtime/frame.js";
export {
  createExecutor,
  execute,
  executeFunction,
  isVMFunctionHandle,
  makeVMFunction,
} from "./backend/execute.js";
export type {
  ExecuteOptions,
  Executor,
  ImportFn,
  VMFunctionHandle,
} from "./backend/execute.js";
