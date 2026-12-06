/**
 * Byteveil core — public API surface.
 *
 * The compiler pipeline (parser → analysis → IR → bytecode → runtime) is built
 * up over milestones M0–M5. This barrel exposes the stable public entry points.
 */

export const version = "0.1.0";

export { AcornParserAdapter } from "./parser/acorn-adapter.js";
export type { ParserAdapter } from "./parser/parser-adapter.js";
export type {
  CommentNode,
  FunctionLikeNode,
  Node,
  ParseOptions,
  ParsedProgram,
  ProgramNode,
  SourceType,
} from "./parser/ast-types.js";
export { isFunctionNode, isNode } from "./parser/ast-types.js";

export { collectFunctions, walk } from "./ast/visitor.js";
export type { VisitCallback } from "./ast/visitor.js";
export { resolveDirective } from "./ast/directives.js";
export type { DirectiveKind } from "./ast/directives.js";

export { checkEligibility } from "./analysis/eligibility.js";
export type { EligibilityResult } from "./analysis/eligibility.js";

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
  OPCODE_INFO,
  OPCODE_COUNT,
  instructionSize,
  isOpcode,
  opcodeName,
} from "./bytecode/isa.js";
export type { Opcode, OpcodeInfo, OperandKind } from "./bytecode/isa.js";

export { FORMAT_VERSION, MAGIC, NO_NAME } from "./bytecode/container.js";
export type {
  BytecodeModule,
  Constant,
  FunctionEntry,
  RuntimeFeatures,
} from "./bytecode/container.js";

export { BytecodeReader, BytecodeFormatError } from "./bytecode/reader.js";
export { serialize } from "./bytecode/serializer.js";
export { decode, validateModule } from "./bytecode/decoder.js";
export { BytecodeBuilder } from "./bytecode/builder.js";
export type { BeginFunctionOptions } from "./bytecode/builder.js";
export { disassemble } from "./bytecode/disassembler.js";
export { createOpcodeMap } from "./bytecode/opcode-map.js";
export type { OpcodeMap } from "./bytecode/opcode-map.js";
export {
  permuteConstantPool,
  collectUsedOpcodes,
} from "./bytecode/transform.js";

export type { Cell, EnvironmentRecord, VMFrame } from "./runtime/frame.js";
export {
  execute,
  executeFunction,
  isVMFunctionHandle,
  makeVMFunction,
} from "./runtime/interpreter.js";
export type {
  ExecuteOptions,
  ImportFn,
  VMFunctionHandle,
} from "./runtime/interpreter.js";
export {
  callHost,
  getGlobal,
  getProperty,
  setProperty,
} from "./runtime/host-interop.js";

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
export { verifyFunctionIR } from "./ir/verifier.js";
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
export { compile, compileFunctionNode, functionName } from "./compile.js";
export type { CompileOptions, CompileResult } from "./compile.js";

// —— M3：源码替换与自包含输出 ——
export { applyEdits } from "./output/source-patcher.js";
export type { SourceEdit } from "./output/source-patcher.js";
export { assembleOutput, buildRuntime, toBase64 } from "./output/bundle.js";
export type { OutputFormat } from "./output/bundle.js";
export { generateRuntime, toUint8ArrayLiteral } from "./runtime/generator.js";
export {
  createRuntime,
  type RuntimeHandle,
  type CreateRuntimeOptions,
} from "./runtime/loader.js";
export { obfuscate } from "./obfuscate.js";
export type { ObfuscateOptions, ObfuscateResult } from "./obfuscate.js";
