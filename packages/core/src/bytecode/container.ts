/**
 * 字节码容器（Bytecode Container）的类型定义与常量。
 *
 * 容器是版本化的二进制结构，逻辑上包含：魔数 / 版本、Runtime 特性标志、
 * 常量池、函数表、代码段。M1 暂不包含异常表与调试元数据。
 */

/** 魔数 "BVBC"，用于快速拒绝错误输入。 */
export const MAGIC = [0x42, 0x56, 0x42, 0x43] as const;

/** 当前字节码格式版本。解码器只接受此版本。 */
export const FORMAT_VERSION = 31;

/** 跳转目标操作数的位宽：代码段可容纳 u16 绝对偏移时用 2，否则回退 4。 */
export type TargetWidth = 2 | 4;

/** 非跳转操作数（slot / const / name / argc / 环境深度）的位宽。 */
export type OperandWidth = 1 | 2;

/** 常量池可存储的值类型。 */
export type Constant =
  undefined | null | boolean | number | bigint | string | RegExp;

/** 函数表项：描述一个 VM 函数在代码段中的位置与栈帧需求。 */
export interface FunctionEntry {
  /** 函数名在常量池中的索引；无名称时为 NO_NAME。 */
  readonly nameIndex: number;
  /** 形参个数（对应局部槽位 0..paramCount-1）。 */
  readonly paramCount: number;
  /** 函数 length（首个默认 / rest 形参之前的形参个数）。 */
  readonly length: number;
  /** 局部槽位总数（含形参）。 */
  readonly localCount: number;
  /** 代码段内的起始偏移。 */
  readonly codeOffset: number;
  /** 代码段内的字节长度。 */
  readonly codeLength: number;
  /**
   * 函数标志位（u16，v17 起序列化为 varUint）：
   * 1 async / 2 strict / 4 generator / 8 arrow / 16 derived / 32 nfe /
   * 64 mappedArguments / 128 hasNestedFunction（体内创建嵌套函数，环境可能逃逸）/
   * 256 constGuardFree（函数内无 mark-const / init-fn-name / refresh-binding，
   * 槽位永远不会带 constant / fnNameBinding 标记）/ 512 tdzGuardFree（函数内无
   * mark-tdz / refresh-binding 且非 async / generator / derived，槽位读取不会
   * 触发 TDZ 检查）/ 1024 flatEnvironment（函数无捕获外层环境与 arguments 映射，
   * 字节码已全部改写为 PLAIN_* 或无槽位敏感指令，运行时帧环境用裸值数组）/
   * 2048 captureFreeNested（本函数及全部嵌套后代均不捕获外层绑定）/
   * 4096 directRootName / 8192 argumentsReadOnly（arguments 只做属性读取）。
   */
  readonly flags: number;
  /** 生成器函数体起始偏移（prologue 之后的字节偏移）。非生成器为 0。 */
  readonly bodyOffset: number;
}

/** nameIndex 为“无名称”时的哨兵值。 */
export const NO_NAME = 0xffffffff;

/** 异常表项：函数内 [start, end) 代码区间的异常由 handler 处理。 */
export interface ExceptionEntry {
  readonly functionId: number;
  readonly start: number;
  readonly end: number;
  readonly handler: number;
  /**
   * 处理器类型：`catch` 捕获普通异常；`finally` 捕获完成信号（如生成器
   * `.return()`）并执行清理代码。普通异常也会进入 finally 处理器。
   */
  readonly kind: "catch" | "finally";
}

/** 解码后的字节码模块，供反汇编器与解释器使用。 */
export interface BytecodeModule {
  readonly version: number;
  readonly featureFlags: number;
  /** 跳转目标操作数位宽（2 或 4 字节）。 */
  readonly targetWidth: TargetWidth;
  /** 非跳转操作数位宽（1 或 2 字节）。 */
  readonly operandWidth: OperandWidth;
  /**
   * 序列化时 Opcode 的物理位宽（1 或 2）。v15 起默认 1：按模块实际出现的
   * opcode 连续 remap；解码后 `code` 始终还原为逻辑 u16，故老工具链无感。
   */
  readonly opcodeWidth?: 1 | 2;
  /**
   * 物理字节 → 逻辑编号的映射表，下标即序列化后的 opcode 字节。
   * 只在 `opcodeWidth === 1` 时非空；解码器回填它，以便再次序列化时保持同一映射。
   */
  readonly opcodeOrder?: readonly number[];
  /** Opcode 随机化种子：0 表示逻辑编号未随机化，非 0 时运行时会据此还原映射。 */
  readonly seed: number;
  readonly constants: readonly Constant[];
  readonly functions: readonly FunctionEntry[];
  readonly exceptions: readonly ExceptionEntry[];
  readonly code: Uint8Array;
}
