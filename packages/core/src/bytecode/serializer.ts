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
import { instructionSize } from "./opcodes.js";
import { compressLZ } from "./compress.js";
import { createCompactOpcodeOrder, createOpcodeMap } from "./opcode-map.js";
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
  SMALL_INT: 8,
  ASCII_STRING: 9,
} as const;

/** 简单的可增长字节写入器。使用 Uint8Array 动态扩容，避免 number[]
 * 的 push 开销与 toUint8Array 时的二次遍历复制。 */
class ByteWriter {
  private buf: Uint8Array;
  private pos = 0;

  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed > this.buf.length) {
      let cap = this.buf.length * 2;
      while (cap < needed) cap *= 2;
      const grown = new Uint8Array(cap);
      grown.set(this.buf.subarray(0, this.pos));
      this.buf = grown;
    }
  }

  u8(value: number): void {
    this.ensure(1);
    this.buf[this.pos++] = value & 0xff;
  }

  u16(value: number): void {
    this.ensure(2);
    const v = value & 0xffff;
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
  }

  u32(value: number): void {
    this.ensure(4);
    const v = value >>> 0;
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
    this.buf[this.pos++] = (v >>> 16) & 0xff;
    this.buf[this.pos++] = (v >>> 24) & 0xff;
  }

  /** 无符号变长整数（LEB128）；容器中的计数与偏移均使用此编码。 */
  varUint(value: number): void {
    let v = value >>> 0;
    while (v >= 0x80) {
      this.ensure(1);
      this.buf[this.pos++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    this.ensure(1);
    this.buf[this.pos++] = v;
  }

  f64(value: number): void {
    this.ensure(8);
    const view = new DataView(
      this.buf.buffer,
      this.buf.byteOffset + this.pos,
      8,
    );
    view.setFloat64(0, value, true);
    this.pos += 8;
  }

  bytes(value: Uint8Array): void {
    this.ensure(value.length);
    this.buf.set(value, this.pos);
    this.pos += value.length;
  }

  /**
   * 写入字符串。纯 ASCII 用单字节码元；其余保留 UTF-16，
   * 以保证孤立代理项（lone surrogate）可精确往返。
   *
   * 当 `seed !== 0` 时，写入的每个字节会与基于 seed 的掩码异或，
   * 使常量池中的字符串在产物中不以明文形式出现；`decode` 端用
   * 相同的 seed 做逆运算还原（异或自逆）。
   */
  string(value: string, seed = 0): void {
    let ascii = true;
    for (let i = 0; i < value.length; i++) {
      if (value.charCodeAt(i) >= 0x80) {
        ascii = false;
        break;
      }
    }
    this.u8(ascii ? TAG.ASCII_STRING : TAG.STRING);
    this.varUint(value.length);
    const mask = (i: number) => (seed + i) & 0xff;
    if (ascii) {
      this.ensure(value.length);
      for (let i = 0; i < value.length; i++)
        this.buf[this.pos++] = value.charCodeAt(i) ^ mask(i);
      return;
    }
    const out = new Uint8Array(value.length * 2);
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      out[i * 2] = (code & 0xff) ^ mask(i * 2);
      out[i * 2 + 1] = (code >>> 8) ^ mask(i * 2 + 1);
    }
    this.bytes(out);
  }

  toUint8Array(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

function writeConstant(writer: ByteWriter, value: Constant, seed = 0): void {
  if (value === undefined) {
    writer.u8(TAG.UNDEFINED);
  } else if (value === null) {
    writer.u8(TAG.NULL);
  } else if (value === true) {
    writer.u8(TAG.TRUE);
  } else if (value === false) {
    writer.u8(TAG.FALSE);
  } else if (typeof value === "number") {
    // 小整数用 zigzag 变长编码；-0 / NaN / Infinity / 大整数仍用 f64 精确保留。
    if (
      Number.isInteger(value) &&
      value >= -0x80000000 &&
      value <= 0x7fffffff &&
      !Object.is(value, -0)
    ) {
      writer.u8(TAG.SMALL_INT);
      writer.varUint(value >= 0 ? value * 2 : -value * 2 - 1);
    } else {
      writer.u8(TAG.NUMBER);
      writer.f64(value);
    }
  } else if (value instanceof RegExp) {
    writer.u8(TAG.REGEXP);
    writer.string(value.source, seed);
    writer.string(value.flags, seed);
  } else if (typeof value === "bigint") {
    // BigInt 无固定位宽：以十进制字符串往返，支持任意大小。
    writer.u8(TAG.BIGINT);
    writer.string(value.toString(10), seed);
  } else {
    writer.string(value, seed);
  }
}

/** 扫描逻辑代码里实际出现的 Opcode；指令非法时直接拒绝序列化。 */
function collectCodeOpcodes(
  code: Uint8Array,
  targetWidth: TargetWidth,
  operandWidth: OperandWidth,
): number[] {
  const used: number[] = [];
  let pos = 0;
  while (pos < code.length) {
    const op = code[pos]! | (code[pos + 1]! << 8);
    const size = instructionSize(op, targetWidth, operandWidth);
    if (size < 1) {
      throw new Error(`serialization error: invalid opcode ${op}`);
    }
    used.push(op);
    pos += size;
  }
  return used;
}

/**
 * 将逻辑代码翻译为物理代码（仅翻译 Opcode 字节，操作数原样保留）。
 *
 * `order` 非空时走 v15 的紧凑编码：物理 opcode 是单个字节，值为其在并集里的
 * 下标；否则沿用 v14 的 u16 + 种子随机映射。
 */
function encodeCode(
  code: Uint8Array,
  targetWidth: TargetWidth,
  operandWidth: OperandWidth,
  order: readonly number[] | undefined,
  map: OpcodeMap | undefined,
): Uint8Array {
  if (order === undefined) {
    if (!map) return code;
    const out: number[] = [];
    let pos = 0;
    while (pos < code.length) {
      const op = code[pos]! | (code[pos + 1]! << 8);
      const size = instructionSize(op, targetWidth, operandWidth);
      if (size < 1) {
        throw new Error(`serialization error: invalid opcode ${op}`);
      }
      const physical = map.logicalToPhysical[op]!;
      out.push(physical & 0xff, (physical >>> 8) & 0xff);
      for (let i = 2; i < size; i++) out.push(code[pos + i]!);
      pos += size;
    }
    return Uint8Array.from(out);
  }

  const logicalToPhysical = new Map<number, number>();
  order.forEach((logical, physical) => {
    logicalToPhysical.set(logical, physical);
  });
  const out: number[] = [];
  let pos = 0;
  while (pos < code.length) {
    const op = code[pos]! | (code[pos + 1]! << 8);
    const size = instructionSize(op, targetWidth, operandWidth);
    if (size < 1) {
      throw new Error(`serialization error: invalid opcode ${op}`);
    }
    const physical = logicalToPhysical.get(op);
    if (physical === undefined) {
      throw new Error(`serialization error: opcode ${op} not in compact map`);
    }
    out.push(physical);
    for (let i = 2; i < size; i++) out.push(code[pos + i]!);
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
  order: readonly number[] | undefined,
  seed = 0,
): void {
  // 紧凑映射放在载荷最前面：下标即序列化后的物理字节，值为逻辑编号。
  // 放在压缩载荷内部，随其余元数据一起被 LZSS 压缩。
  writer.varUint(order?.length ?? 0);
  if (order !== undefined) {
    for (const logical of order) writer.varUint(logical);
  }

  writer.varUint(module.constants.length);
  for (const constant of module.constants)
    writeConstant(writer, constant, seed);

  writer.varUint(module.functions.length);
  for (const fn of module.functions) {
    // 0 表示无名称；真实索引整体 +1。
    writer.varUint(fn.nameIndex === NO_NAME ? 0 : fn.nameIndex + 1);
    writer.varUint(fn.paramCount);
    writer.varUint(fn.length);
    writer.varUint(fn.localCount);
    writer.varUint(fn.codeOffset);
    writer.varUint(fn.codeLength);
    writer.varUint(fn.flags);
    writer.varUint(fn.bodyOffset);
  }

  writer.varUint(module.exceptions.length);
  for (const entry of module.exceptions) {
    writer.varUint(entry.functionId);
    writer.varUint(entry.start);
    writer.varUint(entry.end);
    writer.varUint(entry.handler);
    writer.u8(entry.kind === "finally" ? 1 : 0);
  }

  writer.bytes(
    encodeCode(
      module.code,
      module.targetWidth,
      module.operandWidth,
      order,
      map,
    ),
  );
}

/** 将模块序列化为字节数组。Opcode 随机化由 `module.seed` 决定（0 为不随机化）。 */
export function serialize(
  module: BytecodeModule,
  options: SerializeOptions = {},
): Uint8Array {
  const writer = new ByteWriter();
  // 默认启用紧凑编码；调用方可显式指定 opcodeWidth: 2 退回旧的 u16 映射。
  let opcodeWidth: 1 | 2 = module.opcodeWidth ?? 1;
  let order = module.opcodeOrder;
  if (order === undefined && opcodeWidth === 1) {
    order = createCompactOpcodeOrder(
      collectCodeOpcodes(module.code, module.targetWidth, module.operandWidth),
      module.seed,
    );
    // 超过单字节可表示的范围时静默回退，避免产物无法解码。
    if (order.length > 256) {
      order = undefined;
      opcodeWidth = 2;
    }
  }
  if (opcodeWidth === 2) order = undefined;
  const map: OpcodeMap | undefined =
    opcodeWidth === 2 && module.seed !== 0
      ? createOpcodeMap(module.seed)
      : undefined;

  for (const byte of MAGIC) writer.u8(byte);
  writer.u8(module.version);
  writer.varUint(module.featureFlags);
  // 位 0：跳转宽度（0 = u16，1 = u32）；位 1：操作数宽度（0 = u8，1 = u16）；
  // 位 2：物理 opcode 宽度（0 = u16，1 = u8 + 载荷内并集 remap 表）。
  writer.u8(
    (module.targetWidth === 2 ? 0 : 1) |
      (module.operandWidth === 1 ? 0 : 2) |
      (opcodeWidth === 1 ? 4 : 0),
  );
  writer.u32(module.seed >>> 0);

  const payloadWriter = new ByteWriter();
  writePayload(payloadWriter, module, map, order, module.seed);
  const payload = payloadWriter.toUint8Array();

  // compression: 0 = 原始载荷，1 = LZSS（随后跟 u32 原始长度）。
  if (options.compression === true && payload.length > 0) {
    const compressed = compressLZ(payload);
    // 压缩块还要额外写入标志与原始长度（5 字节），必须把这部分算进收益。
    if (compressed.length + 5 < payload.length) {
      writer.u8(1);
      writer.varUint(payload.length);
      writer.bytes(compressed);
      return writer.toUint8Array();
    }
  }
  writer.u8(0);
  writer.bytes(payload);
  return writer.toUint8Array();
}

export { FORMAT_VERSION };
