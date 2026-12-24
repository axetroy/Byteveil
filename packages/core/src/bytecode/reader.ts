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
  /**
   * 延迟创建的视图：只有 `readF64` 需要它。
   * 早先是构造函数里无条件 new DataView，而每帧都要新建一个读取器
   * （微基准约 58ns/帧），对调用密集的代码是纯浪费。u8/u16/u32 改为直读
   * 字节数组后，DataView 只在常量解码这类冷路径上才创建。
   */
  private view: DataView | undefined;
  /** 当前读取位置（绝对偏移）。解释器会直接修改它以完成跳转。 */
  pos: number;
  /** 读取区间终点（不含）。生成器 prologue 执行后可扩展。 */
  end: number;
  /** 操作数位宽（1 或 2 字节），由容器头部声明。 */
  operandWidth: 1 | 2 = 2;
  /** 预解码后的 u16 指令字视图；对齐的 u16 读取直接走下表，跳过逐字节拼装。 */
  words: Uint16Array | undefined;

  /**
   * 按位宽读取操作数的单态入口。
   *
   * 用实例字段而非原型方法，目的是让热循环里的 `r.readOperand()` 调用点只命中
   * 一个实现（u8 或 u16），避免每次调用都重新分支判断位宽，便于 V8 内联。
   * 设置 `operandWidth` 后必须同步更新本字段（见 createExecState / decoder）。
   */
  readOperand(): number {
    if (this.operandWidth === 1) return this.readU8();
    const pos = this.pos;
    const words = this.words;
    if (words !== undefined && (pos & 1) === 0) {
      if (pos + 1 >= this.end) this.fail(2);
      this.pos = pos + 2;
      return words[pos >>> 1]!;
    }
    return this.readU16();
  }

  /**
   * 读取 opcode：始终读取 2 字节小端无符号整数，返回逻辑编号。
   */
  readOpcode(): number {
    const pos = this.pos;
    const words = this.words;
    if (words !== undefined && (pos & 1) === 0) {
      if (pos + 1 >= this.end) this.fail(2);
      this.pos = pos + 2;
      return words[pos >>> 1]!;
    }
    return this.readU16();
  }

  /**
   * @param bytes 完整字节数组
   * @param start 读取区间起点（含）
   * @param end 读取区间终点（不含）
   */
  constructor(
    readonly bytes: Uint8Array,
    readonly start: number,
    end: number,
    words?: Uint16Array,
  ) {
    this.words = words;
    if (start < 0 || end < start || end > bytes.length) {
      throw new BytecodeFormatError(
        `非法的读取区间: start=${start}, end=${end}, length=${bytes.length}`,
      );
    }
    this.pos = start;
    this.end = end;
  }

  /** 剩余可读字节数。 */
  remaining(): number {
    return this.end - this.pos;
  }

  private fail(n: number): never {
    throw new BytecodeFormatError(
      `bytecode truncated: 需要 ${n} 字节, 位置 ${this.pos}, 区间 [${this.start}, ${this.end})`,
    );
  }

  private ensure(n: number): void {
    if (n < 0 || this.pos + n > this.end) {
      this.fail(n);
    }
  }

  readU8(): number {
    const pos = this.pos;
    if (pos >= this.end) this.fail(1);
    this.pos = pos + 1;
    return this.bytes[pos]!;
  }

  /** 读取 u16 小端无符号整数。 */
  readU16(): number {
    const pos = this.pos;
    if (pos + 1 >= this.end) this.fail(2);
    const words = this.words;
    if (words !== undefined && (pos & 1) === 0) {
      this.pos = pos + 2;
      return words[pos >>> 1]!;
    }
    const bytes = this.bytes;
    this.pos = pos + 2;
    return bytes[pos]! | (bytes[pos + 1]! << 8);
  }

  /** 读取 u32 小端无符号整数。 */
  readU32(): number {
    const pos = this.pos;
    if (pos + 3 >= this.end) this.fail(4);
    const bytes = this.bytes;
    this.pos = pos + 4;
    return (
      (bytes[pos]! |
        (bytes[pos + 1]! << 8) |
        (bytes[pos + 2]! << 16) |
        (bytes[pos + 3]! << 24)) >>>
      0
    );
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
    const pos = this.pos;
    this.pos = pos + 8;
    const view = (this.view ??= new DataView(
      this.bytes.buffer,
      this.bytes.byteOffset,
      this.bytes.byteLength,
    ));
    return view.getFloat64(pos, true);
  }

  /** 读取指定长度的原始字节（返回子数组视图）。 */
  readBytes(n: number): Uint8Array {
    this.ensure(n);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /**
   * 读取带类型标签、长度为变长整数的字符串（ASCII 或 UTF-16）。
   *
   * 当 `seed !== 0` 时，读取的每个字节会与基于 seed 的掩码异或，
   * 与 `serializer.ts` 中 `ByteWriter.string` 的编码逆运算，还原
   * 常量池中被编码的字符串（异或自逆）。
   */
  readString(tag = this.readU8(), seed = 0): string {
    const units = this.readVarUint();
    const mask = (i: number) => (seed + i) & 0xff;
    if (tag === 9) {
      const bytes = this.readBytes(units);
      let out = "";
      for (let i = 0; i < units; i++)
        out += String.fromCharCode(bytes[i]! ^ mask(i));
      return out;
    }
    if (tag !== 5) {
      throw new BytecodeFormatError(`unknown string tag: ${tag}`);
    }
    // UTF-16 码元序列，支持孤立代理项。
    const bytes = this.readBytes(units * 2);
    let out = "";
    for (let i = 0; i < units; i++) {
      const low = bytes[i * 2]! ^ mask(i * 2);
      const high = bytes[i * 2 + 1]! ^ mask(i * 2 + 1);
      out += String.fromCharCode(low | (high << 8));
    }
    return out;
  }
}
