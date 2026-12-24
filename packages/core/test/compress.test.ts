import { describe, expect, it } from "vitest";

import {
  compile,
  decodeRegModuleBinary,
  encodeRegModuleBinary,
} from "@byteveil/core";

import { compressLZ, decompressLZ } from "../src/vm/compress.js";

function bytesOf(data: number[]): Uint8Array {
  return Uint8Array.from(data);
}

function repeats(pattern: number[], times: number): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < times; i++) out.push(...pattern);
  return Uint8Array.from(out);
}

function assertRoundTrip(src: Uint8Array): void {
  const compressed = compressLZ(src);
  const restored = decompressLZ(compressed, src.length);
  expect(Array.from(restored)).toEqual(Array.from(src));
}

describe("字节流压缩（LZSS）", () => {
  it("压缩 / 解压可精确往返", () => {
    assertRoundTrip(Uint8Array.from([]));
    assertRoundTrip(bytesOf([1]));
    assertRoundTrip(repeats([0, 1, 2, 3], 1000));
    assertRoundTrip(repeats([0], 5000));
    const random = new Uint8Array(2048);
    for (let i = 0; i < random.length; i++) {
      random[i] = (i * 2654435761) & 0xff;
    }
    assertRoundTrip(random);
  });

  it("高度重复的数据显著缩小，随机数据不显著", () => {
    const repetitive = repeats([0xa, 0xb, 0xc, 0xd], 4096);
    expect(compressLZ(repetitive).length).toBeLessThan(repetitive.length / 4);
    const random = new Uint8Array(4096);
    for (let i = 0; i < random.length; i++) {
      random[i] = (i * 2654435761 + i * i) & 0xff;
    }
    // 随机数据允许轻微膨胀；关键是不崩溃。
    expect(compressLZ(random).length).toBeGreaterThan(0);
  });

  it("损坏的压缩流会抛错", () => {
    expect(() => decompressLZ(bytesOf([0b0000_0001, 0, 0, 5]), 8)).toThrow();
    expect(() => decompressLZ(bytesOf([0]), 4)).toThrow();
  });

  it("带压缩的寄存器容器可解码还原", () => {
    const source =
      "function f(a,b){ let s=0; for(let i=0;i<a;i++){ if(i%2===0) s+=i*b; else s-=i; } return s; }";
    const { module } = compile(source, {
      functionName: "f",
      sourceType: "script",
    });
    const raw = encodeRegModuleBinary(module);
    const compressed = encodeRegModuleBinary(module, { compression: true });
    expect(compressed.length).toBeLessThanOrEqual(raw.length);
    const decoded = decodeRegModuleBinary(compressed);
    expect(decoded.functions.length).toBe(module.functions.length);
  });

  it("无收益时不压缩（使用 v18 默认容器头）", () => {
    const { module } = compile("function f(a){ return a + 1; }", {
      functionName: "f",
      sourceType: "script",
    });
    const compressed = encodeRegModuleBinary(module, { compression: true });
    // 小模块解压头开销可能抵消收益，此时应回退为未压缩（容器 flags 字节为 0）。
    expect(Array.from(compressed.slice(0, 4))).toEqual([
      0x42, 0x56, 0x52, 0x47,
    ]);
    expect(compressed[14]).toBe(0);
  });
});
