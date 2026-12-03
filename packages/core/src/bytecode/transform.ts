/**
 * 字节码变换（M5）。
 *
 * - {@link permuteConstantPool}：常量池布局扰动（保持语义，仅重排常量并回填索引）。
 * - {@link collectUsedOpcodes}：扫描实际用到的 Opcode，用于 Runtime Feature 裁剪。
 */

import {
  NO_NAME,
  type BytecodeModule,
  type Constant,
  type FunctionEntry,
} from "./container.js";
import { instructionSize, isOpcode, OPCODE_INFO } from "./isa.js";

/** 确定性 PRNG（与 opcode-map 相同的 mulberry32）。 */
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

function readU32(bytes: Uint8Array, pos: number): number {
  return (
    (bytes[pos]! |
      (bytes[pos + 1]! << 8) |
      (bytes[pos + 2]! << 16) |
      (bytes[pos + 3]! << 24)) >>>
    0
  );
}

function writeU32(bytes: Uint8Array, pos: number, value: number): void {
  const v = value >>> 0;
  bytes[pos] = v & 0xff;
  bytes[pos + 1] = (v >>> 8) & 0xff;
  bytes[pos + 2] = (v >>> 16) & 0xff;
  bytes[pos + 3] = (v >>> 24) & 0xff;
}

/** 常量池布局扰动：重排常量并回填 PUSH_CONST / LOAD_GLOBAL / 函数名索引。 */
export function permuteConstantPool(
  module: BytecodeModule,
  seed: number,
): BytecodeModule {
  const n = module.constants.length;
  if (n < 2) return module;

  const rng = mulberry32(seed);
  const perm = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = perm[i]!;
    perm[i] = perm[j]!;
    perm[j] = tmp;
  }

  const oldToNew = new Array<number>(n);
  perm.forEach((oldIndex, newIndex) => {
    oldToNew[oldIndex] = newIndex;
  });

  const constants: Constant[] = perm.map((i) => module.constants[i]!);

  // 回填代码中的常量 / 全局名索引。
  const code = Uint8Array.from(module.code);
  let pos = 0;
  while (pos < code.length) {
    const op = code[pos]!;
    const size = instructionSize(op);
    const operand = isOpcode(op) ? OPCODE_INFO[op].operand : undefined;
    if (operand === "const" || operand === "name") {
      const oldIndex = readU32(code, pos + 1);
      const newIndex = oldToNew[oldIndex];
      if (newIndex === undefined) {
        throw new Error(
          `constant pool shuffle error: index out of range: ${oldIndex}`,
        );
      }
      writeU32(code, pos + 1, newIndex);
    }
    pos += size;
  }

  // 回填函数表 nameIndex。
  const functions: FunctionEntry[] = module.functions.map((fn) => {
    if (fn.nameIndex === NO_NAME) return fn;
    const newIndex = oldToNew[fn.nameIndex];
    if (newIndex === undefined) {
      throw new Error(
        `constant pool shuffle error: function name index out of range: ${fn.nameIndex}`,
      );
    }
    return { ...fn, nameIndex: newIndex };
  });

  return { ...module, constants, functions, code };
}

/** 收集模块中实际出现的逻辑 Opcode。 */
export function collectUsedOpcodes(module: BytecodeModule): Set<number> {
  const used = new Set<number>();
  const code = module.code;
  let pos = 0;
  while (pos < code.length) {
    const op = code[pos]!;
    used.add(op);
    pos += instructionSize(op);
  }
  return used;
}
