/**
 * 序列化器：把 {@link BytecodeModule} 编码为紧凑的 Uint8Array 容器。
 *
 * 编码与 {@link decode}（decoder.ts）必须严格互逆。所有多字节整数采用小端。
 */

import {
  FORMAT_VERSION,
  MAGIC,
  NO_NAME,
  type BytecodeModule,
  type Constant,
  type OperandWidth,
  type TargetWidth,
} from "./container.js";
import { instructionSize } from "./isa.js";
import { compressLZ } from "./compress.js";
import { createOpcodeMap } from "./opcode-map.js";
import type { OpcodeMap } from "./opcode-map.js";

/** 常量池条目的类型标签。 */
const TAG = {
  UNDEFINED: 0,
  NULL: 1,
  TRUE: 2,
  FALSE: 3,
  NUMBER: 4,
  STRING: 5,
  REGEXP: 6,
  BIGINT: 7,
} as const;

/** 简单的可增长字节写入器。 */
class ByteWriter {
  private readonly buf: number[] = [];

  u8(value: number): void {
    this.buf.push(value & 0xff);
  }

  u16(value: number): void {
    const v = value & 0xffff;
    this.buf.push(v & 0xff, (v >>> 8) & 0xff);
  }

  u32(value: number): void {
    const v = value >>> 0;
    this.buf.push(
      v & 0xff,
      (v >>> 8) & 0xff,
      (v >>> 16) & 0xff,
      (v >>> 24) & 0xff,
    );
  }

  f64(value: number): void {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    for (let i = 0; i < 8; i++) this.buf.push(view.getUint8(i));
  }

  bytes(value: Uint8Array): void {
    for (const byte of value) this.buf.push(byte);
  }

  string(value: string): void {
    // 以 UTF-16 码元序列写入，保证孤立代理项（lone surrogate）可精确往返，
    // 不能用 UTF-8（会把孤立代理项替换为 U+FFFD）。
    const units = value.length;
    this.u32(units);
    const out = new Uint8Array(units * 2);
    for (let i = 0; i < units; i++) {
      const code = value.charCodeAt(i);
      out[i * 2] = code & 0xff;
      out[i * 2 + 1] = code >>> 8;
    }
    this.bytes(out);
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.buf);
  }
}

function writeConstant(writer: ByteWriter, value: Constant): void {
  if (value === undefined) {
    writer.u8(TAG.UNDEFINED);
  } else if (value === null) {
    writer.u8(TAG.NULL);
  } else if (value === true) {
    writer.u8(TAG.TRUE);
  } else if (value === false) {
    writer.u8(TAG.FALSE);
  } else if (typeof value === "number") {
    writer.u8(TAG.NUMBER);
    writer.f64(value);
  } else if (value instanceof RegExp) {
    writer.u8(TAG.REGEXP);
    writer.string(value.source);
    writer.string(value.flags);
  } else if (typeof value === "bigint") {
    // BigInt 无固定位宽：以十进制字符串往返（UTF-16 长度前缀），支持任意大小。
    writer.u8(TAG.BIGINT);
    writer.string(value.toString(10));
  } else {
    writer.u8(TAG.STRING);
    writer.string(value);
  }
}

/** 将逻辑代码翻译为物理代码（仅翻译 Opcode 字节，操作数原样保留）。 */
function encodeCode(
  code: Uint8Array,
  targetWidth: TargetWidth,
  operandWidth: OperandWidth,
  map?: OpcodeMap,
): Uint8Array {
  if (!map) return code;
  const out: number[] = [];
  let pos = 0;
  while (pos < code.length) {
    const op = code[pos]!;
    const size = instructionSize(op, targetWidth, operandWidth);
    if (size < 0) throw new Error(`serialization error: invalid opcode ${op}`);
    out.push(map.logicalToPhysical[op]!);
    for (let i = 1; i < size; i++) out.push(code[pos + i]!);
    pos += size;
  }
  return Uint8Array.from(out);
}

/** 序列化选项。 */
export interface SerializeOptions {
  /** 是否对载荷使用 LZSS 压缩（仅在确实变小时采用，否则原样）。 */
  compression?: boolean;
}

/** 写入载荷（常量池、函数表、异常表、代码段）。 */
function writePayload(
  writer: ByteWriter,
  module: BytecodeModule,
  map: OpcodeMap | undefined,
): void {
  writer.u32(module.constants.length);
  for (const constant of module.constants) writeConstant(writer, constant);

  writer.u32(module.functions.length);
  for (const fn of module.functions) {
    writer.u16(fn.nameIndex === NO_NAME ? 0xffff : fn.nameIndex);
    writer.u16(fn.paramCount);
    writer.u16(fn.length);
    writer.u16(fn.localCount);
    writer.u32(fn.codeOffset);
    writer.u32(fn.codeLength);
    writer.u16(fn.flags);
    writer.u32(fn.bodyOffset);
  }

  writer.u32(module.exceptions.length);
  for (const entry of module.exceptions) {
    writer.u16(entry.functionId);
    writer.u32(entry.start);
    writer.u32(entry.end);
    writer.u32(entry.handler);
    writer.u8(entry.kind === "finally" ? 1 : 0);
  }

  writer.bytes(
    encodeCode(module.code, module.targetWidth, module.operandWidth, map),
  );
}

/** 将模块序列化为字节数组。Opcode 随机化由 `module.seed` 决定（0 为不随机化）。 */
export function serialize(
  module: BytecodeModule,
  options: SerializeOptions = {},
): Uint8Array {
  const writer = new ByteWriter();
  const map: OpcodeMap | undefined =
    module.seed !== 0 ? createOpcodeMap(module.seed) : undefined;

  for (const byte of MAGIC) writer.u8(byte);
  writer.u32(module.version);
  writer.u32(module.featureFlags);
  writer.u8(module.targetWidth);
  writer.u8(module.operandWidth);
  writer.u32(module.seed >>> 0);

  const payloadWriter = new ByteWriter();
  writePayload(payloadWriter, module, map);
  const payload = payloadWriter.toUint8Array();

  // compression: 0 = 原始载荷，1 = LZSS（随后跟 u32 原始长度）。
  if (options.compression === true && payload.length > 0) {
    const compressed = compressLZ(payload);
    if (compressed.length < payload.length) {
      writer.u8(1);
      writer.u32(payload.length);
      writer.bytes(compressed);
      return writer.toUint8Array();
    }
  }
  writer.u8(0);
  writer.bytes(payload);
  return writer.toUint8Array();
}

export { FORMAT_VERSION };
