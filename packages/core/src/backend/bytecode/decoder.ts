/**
 * 反序列化器：把 Uint8Array 容器解码为 {@link BytecodeModule}，并做结构校验。
 *
 * 解码器只负责“结构可逆 + 基本合法性”；更深的语义校验由 IR Verifier /
 * 解释器在执行时负责。对输入长度与条目数量设上限，避免恶意输入导致内存膨胀。
 */

import {
  FORMAT_VERSION,
  MAGIC,
  NO_NAME,
  type BytecodeModule,
  type Constant,
  type ExceptionEntry,
  type FunctionEntry,
  type OperandWidth,
  type TargetWidth,
} from "./container.js";
import { instructionSize, isOpcode, OP, OPCODE_INFO } from "./isa.js";
import { decompressLZ } from "./compress.js";
import { createOpcodeMap } from "./opcode-map.js";
import type { OpcodeMap } from "./opcode-map.js";
import { BytecodeFormatError, BytecodeReader } from "./reader.js";

/** 单个容器允许的条目数量上限，防止输入炸弹。 */
const MAX_ENTRIES = 1_000_000;

/** 解压后载荷的长度上限（防止小压缩块声明超大长度导致内存膨胀）。 */
const MAX_PAYLOAD = 1 << 28;

function readConstant(reader: BytecodeReader): Constant {
  const tag = reader.readU8();
  switch (tag) {
    case 0:
      return undefined;
    case 1:
      return null;
    case 2:
      return true;
    case 3:
      return false;
    case 4:
      return reader.readF64();
    case 5:
    case 9:
      // 5 = UTF-16；9 = ASCII。两者都带长度前缀。
      return reader.readString(tag);
    case 6: {
      const source = reader.readString();
      const flags = reader.readString();
      return new RegExp(source, flags);
    }
    case 7:
      // BigInt 常量：十进制字符串还原（与序列化器对称）。
      return BigInt(reader.readString());
    case 8: {
      // zigzag 小整数。
      const zigzag = reader.readVarUint();
      return zigzag % 2 === 0 ? zigzag / 2 : -(zigzag + 1) / 2;
    }
    default:
      throw new BytecodeFormatError(`unknown constant tag: ${tag}`);
  }
}

/** 将物理代码翻译回逻辑代码（仅翻译 Opcode 字节）。 */
function decodeCode(
  code: Uint8Array,
  targetWidth: TargetWidth,
  operandWidth: OperandWidth,
  map?: OpcodeMap,
): Uint8Array {
  if (!map) return code;
  const out: number[] = [];
  let pos = 0;
  while (pos < code.length) {
    const physical = code[pos]!;
    const logical = map.physicalToLogical[physical]!;
    if (logical === undefined || logical < 0) {
      throw new BytecodeFormatError(
        `invalid physical opcode ${physical} @ ${pos}`,
      );
    }
    const size = instructionSize(logical, targetWidth, operandWidth);
    out.push(logical);
    for (let i = 1; i < size; i++) out.push(code[pos + i]!);
    pos += size;
  }
  return Uint8Array.from(out);
}

/** 将字节数组解码为模块。魔数 / 版本 / 长度非法时抛错。 */
export function decode(bytes: Uint8Array): BytecodeModule {
  const reader = new BytecodeReader(bytes, 0, bytes.length);

  const magic = reader.readBytes(MAGIC.length);
  for (let i = 0; i < MAGIC.length; i++) {
    if (magic[i] !== MAGIC[i]) {
      throw new BytecodeFormatError("magic mismatch: not a Byteveil bytecode");
    }
  }

  const version = reader.readU8();
  if (version !== FORMAT_VERSION) {
    throw new BytecodeFormatError(
      `unsupported bytecode version: ${version} (current ${FORMAT_VERSION})`,
    );
  }

  const featureFlags = reader.readVarUint();
  // 位 0：跳转宽度；位 1：操作数宽度。
  const widths = reader.readU8();
  if ((widths & ~3) !== 0) {
    throw new BytecodeFormatError(`unsupported width flags: ${widths}`);
  }
  const targetWidth: TargetWidth = (widths & 1) === 0 ? 2 : 4;
  const operandWidth: OperandWidth = (widths & 2) === 0 ? 1 : 2;
  const seed = reader.readU32();
  const map: OpcodeMap | undefined =
    seed !== 0 ? createOpcodeMap(seed) : undefined;

  // 载荷可能被 LZSS 压缩：0 = 原始，1 = 压缩（随后 u32 原始长度）。
  const compression = reader.readU8();
  let payload: Uint8Array;
  if (compression === 1) {
    const payloadLength = reader.readVarUint();
    if (payloadLength > MAX_PAYLOAD) {
      throw new BytecodeFormatError(
        `payload too large: ${payloadLength} > ${MAX_PAYLOAD}`,
      );
    }
    payload = decompressLZ(reader.readBytes(reader.remaining()), payloadLength);
  } else if (compression === 0) {
    payload = reader.readBytes(reader.remaining());
  } else {
    throw new BytecodeFormatError(`unknown compression: ${compression}`);
  }

  const payloadReader = new BytecodeReader(payload, 0, payload.length);
  payloadReader.operandWidth = operandWidth;
  const { constants, functions, exceptions, code } = decodePayload(
    payloadReader,
    targetWidth,
    operandWidth,
    map,
  );

  return {
    version,
    featureFlags,
    targetWidth,
    operandWidth,
    seed,
    constants,
    functions,
    exceptions,
    code,
  };
}

/** 从（已解压的）载荷读取常量池、函数表、异常表与代码段。 */
function decodePayload(
  reader: BytecodeReader,
  targetWidth: TargetWidth,
  operandWidth: OperandWidth,
  map: OpcodeMap | undefined,
): {
  constants: Constant[];
  functions: FunctionEntry[];
  exceptions: ExceptionEntry[];
  code: Uint8Array;
} {
  const constantCount = reader.readVarUint();
  if (constantCount > MAX_ENTRIES) {
    throw new BytecodeFormatError(`constant pool too large: ${constantCount}`);
  }
  const constants: Constant[] = [];
  for (let i = 0; i < constantCount; i++) constants.push(readConstant(reader));

  const functionCount = reader.readVarUint();
  if (functionCount > MAX_ENTRIES) {
    throw new BytecodeFormatError(`function table too large: ${functionCount}`);
  }
  const functions: FunctionEntry[] = [];
  for (let i = 0; i < functionCount; i++) {
    const nameIndex = reader.readVarUint();
    const paramCount = reader.readVarUint();
    const length = reader.readVarUint();
    const localCount = reader.readVarUint();
    const codeOffset = reader.readVarUint();
    const codeLength = reader.readVarUint();
    const flags = reader.readU8();
    const bodyOffset = reader.readVarUint();
    functions.push({
      nameIndex: nameIndex === 0 ? NO_NAME : nameIndex - 1,
      paramCount,
      length,
      localCount,
      codeOffset,
      codeLength,
      flags,
      bodyOffset,
    });
  }

  const exceptionCount = reader.readVarUint();
  if (exceptionCount > MAX_ENTRIES) {
    throw new BytecodeFormatError(
      `exception table too large: ${exceptionCount}`,
    );
  }
  const exceptions: ExceptionEntry[] = [];
  for (let e = 0; e < exceptionCount; e++) {
    const functionId = reader.readVarUint();
    const start = reader.readVarUint();
    const end = reader.readVarUint();
    const handler = reader.readVarUint();
    const kind = reader.readU8() === 1 ? "finally" : "catch";
    exceptions.push({ functionId, start, end, handler, kind });
  }

  // 剩余字节即代码段（按映射翻译为逻辑代码）。
  const code = decodeCode(
    reader.readBytes(reader.remaining()),
    targetWidth,
    operandWidth,
    map,
  );

  return { constants, functions, exceptions, code };
}

/**
 * 结构 + 指令级校验：确保每个函数的代码段可被完整解码，且常量索引 / 跳转目标合法。
 * 不执行任何逻辑，可用于在加载不可信字节码前做安全检查。
 */
export function validateModule(module: BytecodeModule): void {
  const { code, functions, constants } = module;

  for (const fn of functions) {
    const end = fn.codeOffset + fn.codeLength;
    if (fn.codeOffset > code.length || end > code.length) {
      throw new BytecodeFormatError(
        `函数 ${fn.nameIndex} 的代码区间越界: [${fn.codeOffset}, ${end}) > ${code.length}`,
      );
    }

    let pos = fn.codeOffset;
    while (pos < end) {
      const op = code[pos]!;
      if (!isOpcode(op)) {
        throw new BytecodeFormatError(`invalid opcode ${op} @ ${pos}`);
      }
      const size = instructionSize(op, module.targetWidth, module.operandWidth);
      if (size < 0 || pos + size > end) {
        throw new BytecodeFormatError(`instruction truncated @ ${pos}`);
      }
      const operand = OPCODE_INFO[op].operand;
      if (operand === "target") {
        let u: number;
        if (module.targetWidth === 2) {
          u = code[pos + 1]! | (code[pos + 2]! << 8);
        } else {
          const value =
            code[pos + 1]! |
            (code[pos + 2]! << 8) |
            (code[pos + 3]! << 16) |
            (code[pos + 4]! << 24);
          u = value >>> 0;
        }
        if (u < fn.codeOffset || u > end) {
          throw new BytecodeFormatError(
            `跳转目标越界: ${u} 不在 [${fn.codeOffset}, ${end}] @ ${pos}`,
          );
        }
      } else if (operand === "target-short") {
        const rel = (code[pos + 1]! << 24) >> 24;
        const u = pos + 2 + rel;
        if (u < fn.codeOffset || u > end) {
          throw new BytecodeFormatError(
            `短跳转目标越界: ${u} 不在 [${fn.codeOffset}, ${end}] @ ${pos}`,
          );
        }
      } else if (
        operand === "slots2-const-target-short" ||
        operand === "slots2-const-target"
      ) {
        const relPos = pos + 1 + 3 * module.operandWidth;
        let u: number;
        if (operand === "slots2-const-target-short") {
          u = relPos + 1 + ((code[relPos]! << 24) >> 24);
        } else {
          u =
            module.targetWidth === 2
              ? code[relPos]! | (code[relPos + 1]! << 8)
              : (code[relPos]! |
                  (code[relPos + 1]! << 8) |
                  (code[relPos + 2]! << 16) |
                  (code[relPos + 3]! << 24)) >>>
                0;
        }
        if (u < fn.codeOffset || u > end) {
          throw new BytecodeFormatError(
            `短跳转目标越界: ${u} 不在 [${fn.codeOffset}, ${end}] @ ${pos}`,
          );
        }
      } else if (
        operand === "slots2-target-short" ||
        operand === "slots2-target"
      ) {
        const relPos = pos + 1 + 2 * module.operandWidth;
        let u: number;
        if (operand === "slots2-target-short") {
          u = relPos + 1 + ((code[relPos]! << 24) >> 24);
        } else {
          u =
            module.targetWidth === 2
              ? code[relPos]! | (code[relPos + 1]! << 8)
              : (code[relPos]! |
                  (code[relPos + 1]! << 8) |
                  (code[relPos + 2]! << 16) |
                  (code[relPos + 3]! << 24)) >>>
                0;
        }
        if (u < fn.codeOffset || u > end) {
          throw new BytecodeFormatError(
            `短跳转目标越界: ${u} 不在 [${fn.codeOffset}, ${end}] @ ${pos}`,
          );
        }
      } else if (
        operand !== "none" &&
        operand !== "depth-index" &&
        operand !== "slots3" &&
        operand !== "slots2"
      ) {
        const u =
          module.operandWidth === 1
            ? code[pos + 1]!
            : code[pos + 1]! | (code[pos + 2]! << 8);
        if (operand === "const" || operand === "name") {
          if (u >= constants.length) {
            throw new BytecodeFormatError(
              `常量索引越界: ${u} >= ${constants.length} @ ${pos}`,
            );
          }
        }
      }
      pos += size;
    }
  }
}

/** 便捷构造：跳转到函数代码起点（供反汇编/调试使用）。 */
export { OP };
