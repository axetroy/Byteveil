/**
 * 寄存器模块的紧凑二进制容器（版本 18）。
 *
 * 采用小端定长字段，并支持字符串种子掩码、常量池置换后的模块与 LZSS 压缩。
 * 操作数统一扩为 16 位，解除寄存器与槽位的 255 上限。
 */

import { compressLZ, decompressLZ } from "./compress.js";
import { ROPCODE_COUNT } from "./isa.js";
import { validateRegModule } from "./transform.js";
import type {
  RegConstant,
  RegExceptionEntry,
  RegFunctionEntry,
  RegModule,
} from "./module.js";

const MAGIC = [0x42, 0x56, 0x52, 0x47] as const; // "BVRG"
export const REG_BINARY_VERSION = 18;
const MAX_PAYLOAD = 1 << 28;

const f64View = new DataView(new ArrayBuffer(8));

class Writer {
  readonly bytes: number[] = [];
  u8(value: number): void {
    this.bytes.push(value & 0xff);
  }
  u16(value: number): void {
    this.bytes.push(value & 0xff, (value >> 8) & 0xff);
  }
  u32(value: number): void {
    this.bytes.push(
      value & 0xff,
      (value >>> 8) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 24) & 0xff,
    );
  }
  f64(value: number): void {
    f64View.setFloat64(0, value, true);
    for (let i = 0; i < 8; i++) this.bytes.push(f64View.getUint8(i));
  }
  raw(data: ArrayLike<number>): void {
    for (let i = 0; i < data.length; i++) this.bytes.push(data[i]!);
  }
  /**
   * 字符串使用码元精确保存：ASCII 走 1 字节码元，其余走 UTF-16LE。
   * 这样孤立代理项也能往返；`seed !== 0` 时逐字节异或掩码，避免明文泄漏。
   */
  string(value: string, seed: number): void {
    let ascii = true;
    for (let i = 0; i < value.length; i++) {
      if (value.charCodeAt(i) >= 0x80) {
        ascii = false;
        break;
      }
    }
    this.u8(ascii ? 0 : 1);
    this.u32(value.length);
    if (ascii) {
      for (let i = 0; i < value.length; i++) {
        this.bytes.push(value.charCodeAt(i) ^ ((seed + i) & 0xff));
      }
      return;
    }
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      const mask = (seed + i * 2) & 0xff;
      this.bytes.push((code & 0xff) ^ mask);
      this.bytes.push((code >>> 8) ^ ((mask + 1) & 0xff));
    }
  }
}

class Reader {
  private pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  get remaining(): number {
    return this.bytes.length - this.pos;
  }
  u8(): number {
    if (this.pos >= this.bytes.length) {
      throw new Error("Byteveil VM: truncated binary module");
    }
    return this.bytes[this.pos++]!;
  }
  u16(): number {
    return this.u8() | (this.u8() << 8);
  }
  u32(): number {
    return (
      (this.u8() | (this.u8() << 8) | (this.u8() << 16) | (this.u8() << 24)) >>>
      0
    );
  }
  f64(): number {
    for (let i = 0; i < 8; i++) f64View.setUint8(i, this.u8());
    return f64View.getFloat64(0, true);
  }
  raw(length: number): Uint8Array {
    if (length < 0 || this.pos + length > this.bytes.length) {
      throw new Error("Byteveil VM: truncated binary module");
    }
    const slice = this.bytes.slice(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }
  string(seed: number): string {
    const utf16 = this.u8();
    const length = this.u32();
    if (utf16 !== 0 && utf16 !== 1) {
      throw new Error("Byteveil VM: invalid string encoding tag");
    }
    const bytes = this.raw(utf16 === 0 ? length : length * 2);
    let out = "";
    if (utf16 === 0) {
      for (let i = 0; i < length; i++) {
        out += String.fromCharCode(bytes[i]! ^ ((seed + i) & 0xff));
      }
      return out;
    }
    for (let i = 0; i < length; i++) {
      const mask = (seed + i * 2) & 0xff;
      const lo = bytes[i * 2]! ^ mask;
      const hi = bytes[i * 2 + 1]! ^ ((mask + 1) & 0xff);
      out += String.fromCharCode(lo | (hi << 8));
    }
    return out;
  }
}

function writeConstant(w: Writer, value: RegConstant, seed: number): void {
  if (value === undefined) {
    w.u8(0);
  } else if (value === null) {
    w.u8(1);
  } else if (typeof value === "boolean") {
    w.u8(2);
    w.u8(value ? 1 : 0);
  } else if (typeof value === "number") {
    w.u8(3);
    w.f64(value);
  } else if (typeof value === "bigint") {
    w.u8(4);
    w.string(value.toString(), seed);
  } else if (typeof value === "string") {
    w.u8(5);
    w.string(value, seed);
  } else {
    w.u8(6);
    w.string(value.source, seed);
    w.string(value.flags, seed);
  }
}

function readConstant(r: Reader, seed: number): RegConstant {
  switch (r.u8()) {
    case 0:
      return undefined;
    case 1:
      return null;
    case 2:
      return r.u8() === 1;
    case 3:
      return r.f64();
    case 4:
      return BigInt(r.string(seed));
    case 5:
      return r.string(seed);
    case 6:
      return new RegExp(r.string(seed), r.string(seed));
    default:
      throw new Error("Byteveil VM: invalid constant tag");
  }
}

function writeFunction(w: Writer, fn: RegFunctionEntry, seed: number): void {
  w.u8(fn.flags ?? 0);
  w.u8(fn.paramCount);
  w.u16(fn.length ?? fn.paramCount);
  w.u16(fn.registerCount);
  w.u16(fn.slotCount);
  w.string(fn.name ?? "", seed);
  w.u32(fn.code.length);
  w.raw(fn.code);
}

function readFunction(r: Reader, seed: number): RegFunctionEntry {
  const flags = r.u8();
  const paramCount = r.u8();
  const length = r.u16();
  const registerCount = r.u16();
  const slotCount = r.u16();
  const name = r.string(seed);
  const codeLength = r.u32();
  const code = r.raw(codeLength);
  return {
    name: name === "" ? undefined : name,
    paramCount,
    length,
    registerCount,
    slotCount,
    code,
    flags,
  };
}

export interface EncodeRegModuleOptions {
  /** 字符串掩码种子（0 表示不掩码）；同一种子可复现同一产物。 */
  seed?: number;
  /** 载荷压缩（仅当压缩后确实更小时采用）。 */
  compression?: boolean;
}

/** 把寄存器模块编码为 v18 紧凑二进制容器。 */
export function encodeRegModuleBinary(
  module: RegModule,
  options: EncodeRegModuleOptions = {},
): Uint8Array {
  validateRegModule(module);
  const seed = (options.seed ?? 0) >>> 0;

  const payload = new Writer();
  payload.u32(module.constants.length);
  for (const constant of module.constants)
    writeConstant(payload, constant, seed);
  payload.u32(module.functions.length);
  for (const fn of module.functions) writeFunction(payload, fn, seed);
  const exceptions = module.exceptions ?? [];
  payload.u32(exceptions.length);
  for (const entry of exceptions) {
    payload.u32(entry.functionId);
    payload.u32(entry.start);
    payload.u32(entry.end);
    payload.u32(entry.handler);
    payload.u8(entry.kind === "finally" ? 1 : 0);
    payload.u16(entry.handlerReg);
  }
  const rawPayload = Uint8Array.from(payload.bytes);

  const w = new Writer();
  w.raw(MAGIC);
  w.u16(REG_BINARY_VERSION);
  w.u32(ROPCODE_COUNT);
  w.u32(seed);
  let compressed: Uint8Array | undefined;
  if (options.compression === true && rawPayload.length > 0) {
    const candidate = compressLZ(rawPayload);
    if (candidate.length + 4 < rawPayload.length) compressed = candidate;
  }
  w.u8(compressed ? 1 : 0);
  if (compressed) {
    w.u32(rawPayload.length);
    w.raw(compressed);
  } else {
    w.raw(rawPayload);
  }
  return Uint8Array.from(w.bytes);
}

/** 解码 v18 紧凑二进制容器。 */
export function decodeRegModuleBinary(bytes: Uint8Array): RegModule {
  const r = new Reader(bytes);
  const magic = r.raw(4);
  for (let i = 0; i < 4; i++) {
    if (magic[i] !== MAGIC[i]) {
      throw new Error("Byteveil VM: invalid binary module magic");
    }
  }
  const version = r.u16();
  if (version !== REG_BINARY_VERSION) {
    throw new Error(
      `Byteveil VM: unsupported binary module version ${version}`,
    );
  }
  const opcodeCount = r.u32();
  if (opcodeCount !== ROPCODE_COUNT) {
    throw new Error(
      `Byteveil VM: opcode count mismatch (${opcodeCount} vs ${ROPCODE_COUNT})`,
    );
  }
  const seed = r.u32();
  const flags = r.u8();
  if ((flags & ~1) !== 0) {
    throw new Error(`Byteveil VM: unsupported container flags ${flags}`);
  }
  let payloadBytes: Uint8Array;
  if ((flags & 1) !== 0) {
    const payloadLength = r.u32();
    if (payloadLength > MAX_PAYLOAD) {
      throw new Error("Byteveil VM: compressed payload too large");
    }
    payloadBytes = decompressLZ(r.raw(r.remaining), payloadLength);
  } else {
    payloadBytes = r.raw(r.remaining);
  }
  const payload = new Reader(payloadBytes);
  const constantCount = payload.u32();
  if (constantCount > payload.remaining) {
    throw new Error("Byteveil VM: invalid constant count in binary module");
  }
  const constants: RegConstant[] = [];
  for (let i = 0; i < constantCount; i++) {
    constants.push(readConstant(payload, seed));
  }
  const functionCount = payload.u32();
  if (functionCount > payload.remaining) {
    throw new Error("Byteveil VM: invalid function count in binary module");
  }
  const functions: RegFunctionEntry[] = [];
  for (let i = 0; i < functionCount; i++) {
    functions.push(readFunction(payload, seed));
  }
  const exceptionCount = payload.u32();
  if (exceptionCount > payload.remaining) {
    throw new Error("Byteveil VM: invalid exception count in binary module");
  }
  const exceptions: RegExceptionEntry[] = [];
  for (let i = 0; i < exceptionCount; i++) {
    const functionId = payload.u32();
    const start = payload.u32();
    const end = payload.u32();
    const handler = payload.u32();
    const kindByte = payload.u8();
    if (kindByte !== 0 && kindByte !== 1) {
      throw new Error(
        `Byteveil VM: invalid exception kind ${kindByte} in binary module`,
      );
    }
    const kind = kindByte === 1 ? "finally" : "catch";
    const handlerReg = payload.u16();
    exceptions.push({ functionId, start, end, handler, kind, handlerReg });
  }
  if (payload.remaining !== 0) {
    throw new Error(
      `Byteveil VM: unexpected trailing ${payload.remaining} bytes in binary module`,
    );
  }
  const module: RegModule = { constants, functions, exceptions };
  validateRegModule(module);
  return module;
}
