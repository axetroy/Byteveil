import { describe, expect, it } from "vitest";
import { obfuscate } from "byteveil";

import { base64ByteLength, computeSizeBreakdown } from "./size-breakdown";

/**
 * 体积分解必须**可核对**：三段相加等于产物总字节，运行时那一段就是产物里
 * 真实嵌着的那段，字节码是 `createRuntime("<base64>")` 解码后的字节数。
 * 以前靠「产物里出现长 base64 字符串」猜，运行时那栏是余数，读数没有意义。
 */
const source = `/* @virtualize */ function run(){ return 6 * 7; }\nconsole.log(run());`;
// 假运行时：不需要真有 87 KB，只要够长、能被内嵌即可。
const runtimeSource = `function createRuntime(){ return { call: () => 42 }; }\n${"// runtime padding\n".repeat(8)}`;
const encoder = new TextEncoder();

const bytesOf = (text: string) => encoder.encode(text).length;

/** 从产物里取出字节码载荷，并用 Buffer 独立解码，避免与被测实现互相印证。 */
function bytecodePayload(code: string): number {
  // 第二个参数（运行时选项）可能使调用不以 `")"` 立即结束。
  const matches = [...code.matchAll(/createRuntime\("([A-Za-z0-9+/=]+)"/g)];
  return matches.reduce(
    (sum, match) => sum + Buffer.from(match[1]!, "base64").length,
    0,
  );
}

describe("base64ByteLength", () => {
  it("按填充字符精确换算解码字节", () => {
    expect(base64ByteLength("QQ==")).toBe(1);
    expect(base64ByteLength("QUI=")).toBe(2);
    expect(base64ByteLength("QUJD")).toBe(3);
    const payload = Buffer.from("byteveil".repeat(9)).toString("base64");
    expect(base64ByteLength(payload)).toBe("byteveil".repeat(9).length);
  });
});

describe("computeSizeBreakdown", () => {
  it("内嵌运行时：字节码 / 运行时 / 包装器三段相加等于总量", () => {
    const { code } = obfuscate(source, {
      runtime: { mode: "inline", source: runtimeSource },
    });
    const total = bytesOf(code);
    const parts = computeSizeBreakdown(code);

    expect(parts.map((part) => part.kind)).toEqual([
      "bytecode",
      "runtime",
      "wrapper",
    ]);
    expect(parts.reduce((sum, part) => sum + part.bytes, 0)).toBe(total);
    expect(parts.reduce((sum, part) => sum + part.percent, 0)).toBeCloseTo(
      100,
      6,
    );

    const byKind = Object.fromEntries(parts.map((p) => [p.kind, p.bytes]));
    expect(byKind.bytecode).toBe(bytecodePayload(code));
    // 运行时段 = 运行时源码 + `__bv_createRuntime` 包装（几十字节），不是余数。
    expect(byKind.runtime! - bytesOf(runtimeSource)).toBeGreaterThan(0);
    expect(byKind.runtime! - bytesOf(runtimeSource)).toBeLessThan(80);
    expect(byKind.wrapper).toBeGreaterThan(0);
  });

  it("未内嵌运行时：不出现运行时那一段，也不留 0 B 的空条", () => {
    const { code } = obfuscate(source);
    const total = bytesOf(code);
    const parts = computeSizeBreakdown(code);

    expect(parts.map((part) => part.kind)).toEqual(["bytecode", "wrapper"]);
    expect(parts.every((part) => part.bytes > 0)).toBe(true);
    expect(parts.reduce((sum, part) => sum + part.bytes, 0)).toBe(total);
    expect(parts.find((part) => part.kind === "bytecode")!.bytes).toBe(
      bytecodePayload(code),
    );
  });

  it("空产物不做分解", () => {
    expect(computeSizeBreakdown("")).toEqual([]);
  });
});
