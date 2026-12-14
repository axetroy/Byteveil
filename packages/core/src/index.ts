/**
 * Byteveil core — public API surface.
 *
 * The compiler pipeline (parser → analysis → IR → bytecode → runtime) is built
 * up over milestones M0–M5. This barrel exposes the stable public entry points.
 */

export const version = "0.1.0";

export { AcornParserAdapter } from "./frontend/parser/acorn-adapter.js";
export type { ParserAdapter } from "./frontend/parser/parser-adapter.js";
export type {
  CommentNode,
  FunctionLikeNode,
  Node,
  ParseOptions,
  ParsedProgram,
  ProgramNode,
  SourceType,
} from "./frontend/parser/ast-types.js";
export { isFunctionNode, isNode } from "./frontend/parser/ast-types.js";

export { collectFunctions, walk } from "./frontend/ast/visitor.js";
export type { VisitCallback } from "./frontend/ast/visitor.js";
export {
  SUPPORTED_NODE_TYPES,
  assertSupportedAst,
  findUnsupportedNode,
  unsupportedSyntaxDiagnostic,
} from "./frontend/ast/check.js";
export type { UnsupportedNode } from "./frontend/ast/check.js";
export {
  asExpression,
  asFunction,
  asPattern,
  asStatement,
} from "./frontend/ast/nodes.js";
export type {
  AnyAstNode,
  AstNode,
  AstNodeType,
  BlockStatementNode,
  ClassDeclarationNode,
  ClassElementNode,
  ExpressionNode,
  FunctionNode,
  IdentifierNode,
  LiteralNode,
  PatternNode,
  StatementNode,
  VariableDeclarationNode,
} from "./frontend/ast/nodes.js";
export { resolveDirective } from "./frontend/ast/directives.js";
export type { DirectiveKind } from "./frontend/ast/directives.js";

export { checkEligibility } from "./analysis/eligibility.js";
export type { EligibilityResult } from "./analysis/eligibility.js";
export { DynamicCodeError } from "./analysis/dynamic-code.js";

export {
  ByteveilError,
  error as errorDiagnostic,
  info as infoDiagnostic,
  warning as warningDiagnostic,
} from "./diagnostics/diagnostic.js";
export type {
  Diagnostic,
  DiagnosticSeverity,
} from "./diagnostics/diagnostic.js";
export { formatDiagnostics } from "./diagnostics/formatter.js";
export type { FormatOptions } from "./diagnostics/formatter.js";

export { findVirtualizationCandidates } from "./pipeline.js";
export type {
  CandidateReport,
  FindCandidatesOptions,
  FunctionCandidate,
} from "./pipeline.js";

// —— M1：字节码与 VM 运行时 ——
export {
  OP,
  OPCODE_COUNT,
  featureOpcodes,
  instructionSize,
  isOpcode,
  layoutLabel,
  opcodeLayout,
  opcodeName,
  opcodeOwner,
} from "./backend/bytecode/isa.js";
export type {
  Opcode,
  OpcodeOwner,
  OptionalFeature,
} from "./backend/bytecode/isa.js";

export {
  FORMAT_VERSION,
  MAGIC,
  NO_NAME,
} from "./backend/bytecode/container.js";
export type {
  BytecodeModule,
  Constant,
  FunctionEntry,
  RuntimeFeatures,
} from "./backend/bytecode/container.js";

export {
  BytecodeReader,
  BytecodeFormatError,
} from "./backend/bytecode/reader.js";
export { serialize } from "./backend/bytecode/serializer.js";
export { decode, validateModule } from "./backend/bytecode/decoder.js";
export { BytecodeBuilder } from "./backend/bytecode/builder.js";
export type { BeginFunctionOptions } from "./backend/bytecode/builder.js";
export { disassemble } from "./backend/bytecode/disassembler.js";
export { createOpcodeMap } from "./backend/bytecode/opcode-map.js";
export type { OpcodeMap } from "./backend/bytecode/opcode-map.js";
export {
  permuteConstantPool,
  collectUsedOpcodes,
} from "./backend/bytecode/transform.js";

export {
  RUNTIME_FEATURES,
  collectRuntimeFeatures,
  emptyRuntimeFeatures,
} from "./features.js";
export type {
  RuntimeFeatureDef,
  RuntimeFeatureKey,
  RuntimeFeatureSet,
} from "./features.js";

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

// —— M2：作用域分析、IR 与编译器 ——
export { ScopeAnalyzer } from "./analysis/scope.js";
export type { AnalyzedFunction, Scope, ScopeKind } from "./analysis/scope.js";
export type {
  Binding,
  BindingId,
  BindingKind,
  ScopeId,
} from "./analysis/binding.js";

export { IRBuilder } from "./ir/builder.js";
export { fuseConstantBinary } from "./ir/optimizer.js";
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

export { compileIR, compileFunctionIRs } from "./backend/bytecode/compiler.js";
export {
  compile,
  compileFunctionNode,
  compileFunctionNodes,
  functionName,
} from "./compile.js";
export type {
  CompileGroupResult,
  CompileOptions,
  CompiledTarget,
  CompileResult,
} from "./compile.js";
export { relocateFunctionGroups } from "./ir/relocate.js";
export type { RelocationResult } from "./ir/relocate.js";

// —— M3：源码替换与自包含输出 ——
export { applyEdits } from "./backend/output/source-patcher.js";
export type { SourceEdit } from "./backend/output/source-patcher.js";
export {
  assembleOutput,
  inlineRuntimeRange,
  toBytecodeLiteral,
  toUint8ArrayLiteral,
} from "./backend/output/bundle.js";
export type { OutputFormat } from "./backend/output/bundle.js";
export {
  createRuntime,
  createCoreRuntime,
  type RuntimeHandle,
  type CreateRuntimeOptions,
} from "./runtime/loader.js";
export { obfuscate } from "./obfuscate.js";
export type { ObfuscateOptions, ObfuscateResult } from "./obfuscate.js";
