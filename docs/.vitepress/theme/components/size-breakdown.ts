/**
 * 产物体积分解：把一段产物拆成「字节码 / 运行时 / 包装器」三部分。
 *
 * 这里**不猜**：三段都从产物自身切出来。
 * - 运行时段由 `inlineRuntimeRange()` 定位（产者与展示层共用同一份形状常量），
 *   未内嵌时就是 0，不占一行；
 * - 字节码是 `createRuntime("<base64>")` 里的载荷，按 base64 长度精确换算解码字节；
 * - 余下的全是包装器（IIFE 外壳、`createRuntime` 调用、未虚拟化的源码残片）。
 *
 * 为什么不再用「产物里出现长 base64 字符串」的启发式：那既会把运行时源码里的
 * 字符串算进字节码，也会在极端情况下把字节码算到超过总体积再 clamp，得出
 * 「运行时 0 B」这种读起来像「运行时不要钱」的数字。
 */
import { inlineRuntimeRange } from "byteveil";

export interface RuntimeStats {
  /** 内嵌运行时的原始字节（构建期统计，见 scripts/bundle-runtime.mjs）。 */
  bytes: number;
  /** 内嵌运行时的 gzip 字节。 */
  gzipBytes: number;
}

/** 三段的身份：文案在调用方按语言取，避免把中文标签写进计算逻辑。 */
export type SizePartKind = "bytecode" | "runtime" | "wrapper";

export interface SizePart {
  kind: SizePartKind;
  bytes: number;
  percent: number;
}

const encoder = new TextEncoder();

/**
 * base64 文本解码后的字节数（含 `=` 填充）。
 *
 * 不用 `atob`：Playground 只需要长度，没必要为几个数字分配二进制数组。
 */
export function base64ByteLength(text: string): number {
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return (text.length / 4) * 3 - padding;
}

/**
 * 字节码载荷：`createRuntime("<base64>")` / `__bv_createRuntime("<base64>")`。
 * 第二个参数（运行时选项）可能使调用不以 `")"` 立即结束；载荷本身以引号闭合，
 * 因此只需匹配到 base64 字符串即可。
 */
const BYTECODE_LITERAL = /createRuntime\("([A-Za-z0-9+/=]+)"/g;

/** 把产物拆成若干段；体积为 0 的段不占一行（0% 的空条只会制造疑问）。 */
export function computeSizeBreakdown(code: string): SizePart[] {
  const total = encoder.encode(code).length;
  if (total === 0) return [];

  // 运行时段先从产物里切掉：它内部也可能出现形如 `createRuntime("…")` 的文本。
  const runtime = inlineRuntimeRange(code);
  const runtimeBytes = runtime
    ? encoder.encode(code.slice(runtime.start, runtime.end)).length
    : 0;
  const rest = runtime
    ? code.slice(0, runtime.start) + code.slice(runtime.end)
    : code;

  let bytecodeBytes = 0;
  for (const match of rest.matchAll(BYTECODE_LITERAL)) {
    bytecodeBytes += base64ByteLength(match[1]!);
  }
  bytecodeBytes = Math.min(bytecodeBytes, total - runtimeBytes);

  const wrapperBytes = Math.max(0, total - runtimeBytes - bytecodeBytes);
  const parts: Array<[SizePartKind, number]> = [
    ["bytecode", bytecodeBytes],
    ["runtime", runtimeBytes],
    ["wrapper", wrapperBytes],
  ];
  return parts
    .filter(([, bytes]) => bytes > 0)
    .map(([kind, bytes]) => ({
      kind,
      bytes,
      percent: (bytes / total) * 100,
    }));
}
