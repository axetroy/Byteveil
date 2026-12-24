/**
 * 进阶入口：编译器各层的构件，供测试、工具与自己搭流水线的使用方。
 *
 * 主入口（`byteveil` / `@byteveil/core`）只保留稳定 API：混淆、编译、运行时、
 * 诊断、VM 字节码容器与反汇编。IR、VM 构建器、执行桥接这些实现细节放在这里，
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
export { verifyFunctionIR, collectUninitializedReads } from "./ir/verifier.js";
export type { UninitializedRead } from "./ir/verifier.js";
export { NO_NAME } from "./ir/constants.js";
export type { Constant } from "./ir/constants.js";
export type {
  BasicBlock,
  BinaryOperator,
  BlockId,
  FunctionIR,
  IRInstruction,
  Terminator,
  UnaryOperator,
} from "./ir/nodes.js";
export { relocateFunctionGroups } from "./ir/relocate.js";
export type { RelocationResult } from "./ir/relocate.js";

// —— 编译入口与执行桥接 ——
export {
  compile,
  compileFunctionNode,
  compileFunctionNodes,
  compileRegister,
  compileRegisterFunctionNode,
  compileRegisterFunctionNodes,
  functionName,
} from "./compile.js";
export type {
  CompileGroupResult,
  CompileOptions,
  CompileRegisterGroupResult,
  CompileRegisterResult,
  CompiledTarget,
  CompileResult,
} from "./compile.js";
export { applyEdits } from "./backend/output/source-patcher.js";
export type { SourceEdit } from "./backend/output/source-patcher.js";
export {
  createExecutor,
  execute,
  executeFunction,
  isVMFunctionHandle,
  makeVMFunction,
} from "./backend/execute.js";
export type {
  ExecutableModule,
  ExecuteOptions,
  Executor,
  ImportFn,
  VMFunctionHandle,
} from "./backend/execute.js";

// —— 寄存器式 VM：编译、编码、反汇编与执行链路 ——
export {
  BIN_KIND,
  ROP,
  ROPCODE_COUNT,
  FeedbackVector,
  RegAssembler,
  createFeedbackVector,
  RegisterUnsupportedError,
  REG_BINARY_VERSION,
  REG_OPERAND_BYTES,
  compileRegisterIR,
  compileRegisterIRs,
  collectUsedRegOpcodes,
  permuteRegConstantPool,
  decodeRegModule,
  decodeRegModuleBinary,
  disassembleRegModule,
  encodeRegModuleBinary,
  executeRegModule,
  getModuleFeedbackVector,
  resetModuleFeedbackVector,
  regInstructionSize,
  regOpcodeName,
  serializeRegModule,
  validateRegModule,
} from "./vm/index.js";
export type {
  BinKind,
  BinarySiteFeedback,
  BinarySiteState,
  CallSiteCacheEntry,
  CallSiteFeedback,
  CallSiteState,
  CallTargetKind,
  ExecuteRegOptions,
  FeedbackStats,
  PropertyReadCacheEntry,
  PropertySiteFeedback,
  PropertyWriteCacheEntry,
  RegExceptionEntry,
  RegConstant,
  RegFunctionEntry,
  RegModule,
  RegOpcode,
} from "./vm/index.js";
