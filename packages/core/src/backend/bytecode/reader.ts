/**
 * 带边界检查的字节读取器。
 *
 * 所有 Opcode 分支都通过本类读取操作数，禁止在解释器里随意访问数组下标，
 * 从而把“越界 / 截断”统一转化为可诊断的错误，避免读到非法内存。
 */

/** 字节码格式错误：魔数不符、版本不支持、越界读取、非法长度等。 */
export class BytecodeFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BytecodeFormatError";
  }
}

export class BytecodeReader {
  private readonly view: DataView;
  /** 当前读取位置（绝对偏移）。解释器会直接修改它以完成跳转。 */
  pos: number;
  /** 读取区间终点（不含）。生成器 prologue 执行后可扩展。 */
  end: number;
  /** 操作数位宽（1 或 2 字节），由容器头部声明。 */
  operandWidth: 1 | 2 = 2;

  /**
   * @param bytes 完整字节数组
   * @param start 读取区间起点（含）
   * @param end 读取区间终点（不含）
   */
  constructor(
    readonly bytes: Uint8Array,
    readonly start: number,
    end: number,
  ) {
    if (start < 0 || end < start || end > bytes.length) {
      throw new BytecodeFormatError(
        `非法的读取区间: start=${start}, end=${end}, length=${bytes.length}`,
      );
    }
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = start;
    this.end = end;
  }

  /** 剩余可读字节数。 */
  remaining(): number {
    return this.end - this.pos;
  }

  private ensure(n: number): void {
    if (n < 0 || this.pos + n > this.end) {
      throw new BytecodeFormatError(
        `bytecode truncated: 需要 ${n} 字节, 位置 ${this.pos}, 区间 [${this.start}, ${this.end})`,
      );
    }
  }

  readU8(): number {
    this.ensure(1);
    return this.view.getUint8(this.pos++);
  }

  /** 读取 u16 小端无符号整数。 */
  readU16(): number {
    this.ensure(2);
    const value = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return value;
  }

  /** 按容器声明的操作数位宽读取（slot / const / name / argc / 环境深度等）。 */
  readOperand(): number {
    return this.operandWidth === 1 ? this.readU8() : this.readU16();
  }

  /** 读取 u32 小端无符号整数。 */
  readU32(): number {
    this.ensure(4);
    const value = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return value;
  }

  /** 读取无符号变长整数（LEB128），最多 5 字节（u32 范围）。 */
  readVarUint(): number {
    let result = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.readU8();
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) {
        if (result > 0xffffffff) break;
        return result;
      }
    }
    throw new BytecodeFormatError("varint overflow");
  }

  /** 读取 f64 小端双精度浮点。 */
  readF64(): number {
    this.ensure(8);
    const value = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return value;
  }

  /** 读取指定长度的原始字节（返回子数组视图）。 */
  readBytes(n: number): Uint8Array {
    this.ensure(n);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** 读取带类型标签、长度为变长整数的字符串（ASCII 或 UTF-16）。 */
  readString(tag = this.readU8()): string {
    const units = this.readVarUint();
    if (tag === 9) {
      const bytes = this.readBytes(units);
      let out = "";
      for (let i = 0; i < units; i++) out += String.fromCharCode(bytes[i]!);
      return out;
    }
    if (tag !== 5) {
      throw new BytecodeFormatError(`unknown string tag: ${tag}`);
    }
    // UTF-16 码元序列，支持孤立代理项。
    const bytes = this.readBytes(units * 2);
    let out = "";
    for (let i = 0; i < units; i++) {
      out += String.fromCharCode(bytes[i * 2]! | (bytes[i * 2 + 1]! << 8));
    }
    return out;
  }
}
