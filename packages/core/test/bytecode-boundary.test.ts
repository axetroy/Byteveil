import { describe, expect, it } from "vitest";

import {
  BytecodeFormatError,
  BytecodeReader,
  decode,
  serialize,
  validateModule,
} from "@byteveil/core";
import { BytecodeBuilder } from "@byteveil/core/advanced";

// 构造一个示例模块：add(a, b) { const s = a + b; return s; }
function sample() {
  const b = new BytecodeBuilder();
  b.beginFunction({ name: "add", paramCount: 2, localCount: 3 });
  b.loadLocal(0).loadLocal(1).add().storeLocal(2).loadLocal(2).return_();
  b.endFunction();
  return b.build();
}

describe("BytecodeReader 边界", () => {
  it("非法读取区间在构造时抛错", () => {
    const bytes = new Uint8Array(4);
    // start < 0
    expect(() => new BytecodeReader(bytes, -1, 4)).toThrow(BytecodeFormatError);
    // end < start
    expect(() => new BytecodeReader(bytes, 3, 2)).toThrow(BytecodeFormatError);
    // end > length
    expect(() => new BytecodeReader(bytes, 0, 5)).toThrow(BytecodeFormatError);
  });

  it("remaining 返回剩余字节数", () => {
    const r = new BytecodeReader(new Uint8Array([1, 2, 3]), 1, 3);
    expect(r.remaining()).toBe(2);
    r.readU8();
    expect(r.remaining()).toBe(1);
  });

  it("越界读取各类整数时抛 truncation 错误", () => {
    // readU8 越界
    expect(() => new BytecodeReader(new Uint8Array(0), 0, 0).readU8()).toThrow(
      BytecodeFormatError,
    );
    // readU16 越界（只有 1 字节）
    expect(() =>
      new BytecodeReader(new Uint8Array([1]), 0, 1).readU16(),
    ).toThrow(BytecodeFormatError);
    // readU32 越界（只有 3 字节）
    expect(() =>
      new BytecodeReader(new Uint8Array([1, 2, 3]), 0, 3).readU32(),
    ).toThrow(BytecodeFormatError);
    // readF64 越界（只有 7 字节）
    expect(() => new BytecodeReader(new Uint8Array(7), 0, 7).readF64()).toThrow(
      BytecodeFormatError,
    );
    // readBytes 越界
    expect(() =>
      new BytecodeReader(new Uint8Array(2), 0, 2).readBytes(3),
    ).toThrow(BytecodeFormatError);
  });

  it("readVarUint 读取 LEB128 并在溢出时抛错", () => {
    // 单字节 0x05
    expect(new BytecodeReader(new Uint8Array([0x05]), 0, 1).readVarUint()).toBe(
      5,
    );
    // 两字节：0x80 0x01 => 128
    expect(
      new BytecodeReader(new Uint8Array([0x80, 0x01]), 0, 2).readVarUint(),
    ).toBe(128);
    // 连续 5 个 0x80 触发 varint overflow
    const over = new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80]);
    expect(() => new BytecodeReader(over, 0, 5).readVarUint()).toThrow(
      /varint overflow/,
    );
  });

  it("readF64 正确读取小端双精度", () => {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, 3.14159, true);
    const r = new BytecodeReader(new Uint8Array(buf), 0, 8);
    expect(r.readF64()).toBeCloseTo(3.14159);
  });

  it("readString 支持 ASCII(tag 9) 与 UTF-16(tag 5) 及未知标签抛错", () => {
    // 调用约定：tag 由调用者先行读取，readString(tag) 只读 len + data。
    // 注意 ASCII 分支始终按 seed 掩码异或还原（seed=0 时 mask(i)=i），
    // 因此这里给出编码后的字节：'a'^0, 'b'^1, 'c'^2。
    const ascii = new BytecodeReader(
      new Uint8Array([3, 0x61, 0x63, 0x61]),
      0,
      4,
    );
    expect(ascii.readString(9)).toBe("abc");

    // 不传 tag 时默认从流中读一个字节作为标签。
    const asciiDefault = new BytecodeReader(
      new Uint8Array([9, 3, 0x61, 0x63, 0x61]),
      0,
      5,
    );
    expect(asciiDefault.readString()).toBe("abc");

    // UTF-16：len 1 + 一个码元 'A'（seed=0 时低字节 ^ 0、高字节 ^ 1，故高字节异或 1）。
    // 'A' = 0x0041；编码后低 0x41、高 0x00 ^ 1 = 0x01。
    const utf16 = new BytecodeReader(new Uint8Array([1, 0x41, 0x01]), 0, 3);
    expect(utf16.readString(5)).toBe("A");

    // 未知标签
    const bad = new BytecodeReader(new Uint8Array([1, 0x61]), 0, 2);
    expect(() => bad.readString(7)).toThrow(/unknown string tag/);
  });

  it("readString 带 seed 时异或解码（ASCII）", () => {
    // seed=1 时，字符 'A'(0x41) ^ 1 = 0x40，逐下标掩码 (seed+i)&0xff
    const seed = 1;
    const plain = "AB";
    const bytes = [9, plain.length];
    for (let i = 0; i < plain.length; i++) {
      bytes.push(plain.charCodeAt(i) ^ ((seed + i) & 0xff));
    }
    const r = new BytecodeReader(new Uint8Array(bytes), 0, bytes.length);
    expect(r.readString(undefined, seed)).toBe(plain);
  });
});

describe("decode 边界校验", () => {
  it("拒绝 magic 不符", () => {
    const bytes = serialize(sample());
    bytes[0] = 0;
    expect(() => decode(bytes)).toThrow(/magic mismatch/);
  });

  it("拒绝不支持的版本", () => {
    const bytes = serialize(sample());
    bytes[4] = 99;
    expect(() => decode(bytes)).toThrow(/version/);
  });

  it("拒绝非法宽度标志位", () => {
    const bytes = serialize(sample());
    // 结构：magic(4) + version(1) + featureFlags(varuint) + widths(1)
    // 假定 featureFlags 为单字节 0（无特性），widths 位于偏移 6。
    // 位 0-2 已被使用，位 3 (0x08) 是未定义的，应被拒绝。
    bytes[6] = 0x08;
    expect(() => decode(bytes)).toThrow(/width flags/);
  });

  it("拒绝未知压缩标志", () => {
    const bytes = serialize(sample());
    // magic(4)+version(1)+featureFlags(1)+widths(1)+seed(4) = 11 字节，
    // 压缩标志位于偏移 11。
    bytes[11] = 0x07;
    expect(() => decode(bytes)).toThrow(/compression/);
  });
});

describe("decode 种子往返", () => {
  it("seed 非 0 时 Opcode 映射翻译与常量池异或解码可逆", () => {
    const base = sample();
    // 注入一个字符串常量以覆盖常量池异或解码路径。
    const mod = {
      ...base,
      constants: [...base.constants, "secret"],
      seed: 12345,
    };
    const bytes = serialize(mod);
    const decoded = decode(bytes);
    expect(decoded.seed).toBe(12345);
    expect(decoded.constants).toEqual([...mod.constants]);
    expect(Array.from(decoded.code)).toEqual(Array.from(mod.code));
  });
});

describe("validateModule 边界校验", () => {
  it("拒绝代码区间越界的函数", () => {
    const base = sample();
    const mod = {
      ...base,
      functions: [
        { ...base.functions[0]!, codeOffset: base.code.length + 10 },
        ...base.functions.slice(1),
      ],
    };
    expect(() => validateModule(mod)).toThrow(/越界/);
  });

  it("拒绝常量索引越界", () => {
    const mod = sample();
    // 首条指令改为 PUSH_CONST(1)，操作数指向常量池外的索引（255）。
    // 2 字节 opcode：低字节在前，高字节在后。
    mod.code[0] = 1; // PUSH_CONST 低字节
    mod.code[1] = 0; // PUSH_CONST 高字节
    mod.code[2] = 0xff; // 常量索引 255，超出空常量池
    expect(() => validateModule(mod)).toThrow(/常量索引越界/);
  });

  it("拒绝跳转目标越界", () => {
    const mod = sample();
    // 首条指令改为 JUMP(66)，目标指向 code 长度之外。
    mod.code[0] = 66; // JUMP 低字节
    mod.code[1] = 0; // JUMP 高字节
    mod.code[2] = 0xfe; // 目标低字节
    mod.code[3] = 0xff; // 目标高字节，远超出函数代码区间
    expect(() => validateModule(mod)).toThrow(/跳转目标越界/);
  });
});
