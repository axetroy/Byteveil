/**
 * 物理 Opcode 映射（M5：Opcode 随机化）。
 *
 * 逻辑 Opcode 与物理 Opcode 分离：每次构建用随机种子生成一个双射，把逻辑编号
 * 映射到互不相同的物理字节。编译器、序列化器与 Runtime 共享同一份映射，从而
 * 解码一致。相同种子产生相同映射，保证可复现构建。种子不是加密密钥。
 */

import { OPCODE_COUNT } from "./opcodes.js";

export interface OpcodeMap {
  /** 逻辑编号 → 物理字节（长度 = OPCODE_COUNT）。 */
  readonly logicalToPhysical: number[];
  /** 物理字节 → 逻辑编号（长度 65536，未用为 -1）。 */
  readonly physicalToLogical: number[];
}

/** mulberry32 确定性伪随机数发生器。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function (): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 序列化与反序列化都会按种子取映射，而映射是 seed/count 的纯函数。
 * 大型项目里每个文件都洗一次 256 元素的牌纯属重复劳动，按参数缓存。
 * 种子取值有限（通常就配置里那几个），缓存不会无界增长。
 */
const opcodeMapCache = new Map<string, OpcodeMap>();

/** 由种子生成物理 Opcode 映射（默认覆盖全部逻辑 Opcode）。 */
export function createOpcodeMap(
  seed: number,
  count: number = OPCODE_COUNT,
): OpcodeMap {
  const key = `${seed}:${count}`;
  const cached = opcodeMapCache.get(key);
  if (cached) return cached;

  const rng = mulberry32(seed);
  // 0..65535 的池，部分 Fisher–Yates 洗牌后取前 count 个作为物理字节。
  const pool = Array.from({ length: 65536 }, (_, i) => i);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }

  const logicalToPhysical = pool.slice(0, count);
  const physicalToLogical = new Array<number>(65536).fill(-1);
  logicalToPhysical.forEach((physical, logical) => {
    physicalToLogical[physical] = logical;
  });

  const map = { logicalToPhysical, physicalToLogical };
  opcodeMapCache.set(key, map);
  return map;
}
