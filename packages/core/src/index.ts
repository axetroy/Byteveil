/**
 * Byteveil core — 稳定公共 API。
 *
 * 只放普通使用方需要的入口：解析适配器、诊断、编译、运行时、字节码容器与
 * 反汇编、产物拼装、`obfuscate()`。IR、字节码构建器、执行桥接等实现构件在
 * `@byteveil/core/advanced`，不承诺兼容。
 */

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

export { collectFunctions, walk } from "./frontend/ast/visitor.js";
export type { VisitCallback } from "./frontend/ast/visitor.js";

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

// —— 字节码：指令集、容器、序列化与反汇编 ——
export {
  OP,
  OPCODE_COUNT,
  instructionSize,
  isOpcode,
  layoutLabel,
  opcodeLayout,
  opcodeName,
} from "./bytecode/isa.js";
export type { Opcode } from "./bytecode/isa.js";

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
export { disassemble } from "./bytecode/disassembler.js";

// —— 编译入口 ——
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

// —— 产物拼装与运行时 ——
export {
  assembleOutput,
  inlineRuntimeRange,
  MISSING_RUNTIME_MARKER,
  PRODUCT_MARKER,
  RUNTIME_MARKER,
  toBytecodeLiteral,
  toUint8ArrayLiteral,
} from "./backend/output/bundle.js";
export type { OutputFormat } from "./backend/output/bundle.js";
export {
  createRuntime,
  type RuntimeHandle,
  type CreateRuntimeOptions,
} from "./runtime/loader.js";
export { obfuscate } from "./obfuscate.js";
export type {
  ObfuscateOptions,
  ObfuscateResult,
  RuntimeOutput,
} from "./obfuscate.js";
export { rewriteModuleBody } from "./obfuscate/module-body.js";
export type {
  ModuleBodyRewriteOptions,
  ModuleBodyRewriteResult,
} from "./obfuscate/module-body.js";
