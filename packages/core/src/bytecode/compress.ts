/**
 * 轻量字节流压缩（LZSS）。
 *
 * 自定义容器在序列化时可选用：压缩块由若干“控制字节 + 最多 8 个条目”组成，
 * 位=0 为字面字节，位=1 为“16 位反向距离 + 8 位长度”的匹配。解压按目标长度
 * 驱动（不依赖输入结束），因此末组可不满 8 项。
 *
 * 自研而非引入依赖：算法小、可差分测试、无运行时体积负担之外的代价。
 */

/** 最短匹配长度（低于此长度直接落字面，避免反而变长）。 */
const MIN_MATCH = 3;
/** 最长匹配长度（长度字段为 u8）。 */
const MAX_MATCH = 255;
/** 反向距离上限（距离字段为 u16）。 */
const MAX_DISTANCE = 0xffff;

/** 压缩字节流。对高度重复的字节码通常能显著缩小。 */
export function compressLZ(src: Uint8Array): Uint8Array {
  const n = src.length;
  const out: number[] = [];
  // 3 字节窗口键 → 最近一次出现的位置（贪心 LZSS，单候选）。
  const head = new Map<number, number>();
  const keyAt = (p: number): number =>
    (src[p]! << 16) | (src[p + 1]! << 8) | src[p + 2]!;

  let i = 0;
  while (i < n) {
    // 预留控制字节，条目结束后回填。
    const ctrlPos = out.length;
    out.push(0);
    let flags = 0;
    let item = 0;

    while (item < 8 && i < n) {
      let bestLength = 0;
      let bestDistance = 0;
      if (i + MIN_MATCH <= n) {
        const key = keyAt(i);
        const candidate = head.get(key);
        head.set(key, i);
        if (candidate !== undefined) {
          const distance = i - candidate;
          if (distance > 0 && distance <= MAX_DISTANCE) {
            let length = 0;
            while (
              i + length < n &&
              length < MAX_MATCH &&
              src[candidate + length] === src[i + length]
            ) {
              length++;
            }
            if (length >= MIN_MATCH) {
              bestLength = length;
              bestDistance = distance;
            }
          }
        }
      }

      if (bestLength >= MIN_MATCH) {
        flags |= 1 << item;
        out.push(bestDistance & 0xff, (bestDistance >>> 8) & 0xff, bestLength);
        // 匹配段内部位置也纳入字典，提升后续命中率。
        for (let p = i + 1; p < i + bestLength && p + MIN_MATCH <= n; p++) {
          head.set(keyAt(p), p);
        }
        i += bestLength;
      } else {
        out.push(src[i]!);
        i += 1;
      }
      item += 1;
    }

    out[ctrlPos] = flags;
  }

  return Uint8Array.from(out);
}

/**
 * 解压 LZSS 字节流，输出长度由 `outLength` 决定（同时也是校验）。
 * 输入损坏（越界引用）时抛错。
 */
export function decompressLZ(data: Uint8Array, outLength: number): Uint8Array {
  const out = new Uint8Array(outLength);
  let ip = 0;
  let op = 0;
  while (op < outLength) {
    if (ip >= data.length) {
      throw new Error("bytecode decompression error: truncated stream");
    }
    const flags = data[ip++]!;
    for (let bit = 0; bit < 8 && op < outLength; bit++) {
      if ((flags & (1 << bit)) !== 0) {
        if (ip + 3 > data.length) {
          throw new Error("bytecode decompression error: truncated match");
        }
        const distance = data[ip]! | (data[ip + 1]! << 8);
        const length = data[ip + 2]!;
        ip += 3;
        if (distance === 0 || distance > op) {
          throw new Error("bytecode decompression error: invalid distance");
        }
        if (op + length > outLength) {
          throw new Error(
            "bytecode decompression error: match overruns output",
          );
        }
        for (let j = 0; j < length; j++) {
          out[op] = out[op - distance]!;
          op++;
        }
      } else {
        if (ip >= data.length) {
          throw new Error("bytecode decompression error: truncated literal");
        }
        out[op] = data[ip++]!;
        op++;
      }
    }
  }
  return out;
}
