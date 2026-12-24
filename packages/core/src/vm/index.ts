/**
 * 寄存器式 VM 入口：指令集、模块容器、编码、反汇编、降级与解释器。
 */

export { ROP, ROPCODE_COUNT, BIN_KIND } from "./isa.js";
export type { RegOpcode, BinKind } from "./isa.js";
export type {
  RegConstant,
  RegExceptionEntry,
  RegFunctionEntry,
  RegModule,
} from "./module.js";
export { FeedbackVector, createFeedbackVector } from "./feedback.js";
export type {
  BinarySiteFeedback,
  BinarySiteState,
  CallSiteCacheEntry,
  CallSiteFeedback,
  CallSiteState,
  CallTargetKind,
  FeedbackStats,
  PropertyReadCacheEntry,
  PropertySiteFeedback,
  PropertyWriteCacheEntry,
} from "./feedback.js";
export { serializeRegModule, decodeRegModule } from "./module.js";
export {
  RegAssembler,
  disassembleRegModule,
  regOpcodeName,
} from "./assembler.js";
export {
  compileRegisterIR,
  compileRegisterIRs,
  RegisterUnsupportedError,
} from "./lower.js";
export {
  executeRegModule,
  getModuleFeedbackVector,
  resetModuleFeedbackVector,
} from "./interpreter.js";
export type { ExecuteRegOptions } from "./interpreter.js";
export {
  REG_OPERAND_BYTES,
  collectUsedRegOpcodes,
  permuteRegConstantPool,
  regInstructionSize,
  validateRegModule,
} from "./transform.js";
export {
  REG_BINARY_VERSION,
  decodeRegModuleBinary,
  encodeRegModuleBinary,
} from "./codec.js";
