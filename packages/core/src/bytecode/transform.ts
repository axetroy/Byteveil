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
  type OpcodeWidth,
} from "./container.js";
import {
  LAYOUT_CONST,
  LAYOUT_NAME,
  instructionSize,
  isOpcode,
  opcodeLayout,
} from "./opcodes.js";
import { OP } from "./isa.js";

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

function readU16(bytes: Uint8Array, pos: number): number {
  return bytes[pos]! | (bytes[pos + 1]! << 8);
}

function writeU16(bytes: Uint8Array, pos: number, value: number): void {
  const v = value & 0xffff;
  bytes[pos] = v & 0xff;
  bytes[pos + 1] = (v >>> 8) & 0xff;
}

function readOperand(bytes: Uint8Array, pos: number, width: 1 | 2): number {
  return width === 1 ? bytes[pos]! : readU16(bytes, pos);
}

function writeOperand(
  bytes: Uint8Array,
  pos: number,
  value: number,
  width: 1 | 2,
): void {
  if (width === 1) {
    bytes[pos] = value & 0xff;
  } else {
    writeU16(bytes, pos, value);
  }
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
  const opcodeWidth: OpcodeWidth = module.opcodeWidth;
  let pos = 0;
  while (pos < code.length) {
    const op =
      opcodeWidth === 1 ? code[pos]! : code[pos]! | (code[pos + 1]! << 8);
    const size = instructionSize(
      op,
      module.targetWidth,
      module.operandWidth,
      opcodeWidth,
    );
    const layout = isOpcode(op) ? opcodeLayout(op) : -1;
    const operandBase = pos + opcodeWidth;
    if (layout === LAYOUT_CONST || layout === LAYOUT_NAME) {
      const oldIndex = readOperand(code, operandBase, module.operandWidth);
      const newIndex = oldToNew[oldIndex];
      if (newIndex === undefined) {
        throw new Error(
          `constant pool shuffle error: index out of range: ${oldIndex}`,
        );
      }
      writeOperand(code, operandBase, newIndex, module.operandWidth);
    } else if (op === OP.DECLARE_GLOBAL_LEXICAL) {
      // 第一个操作数是名字索引（第二个是槽位，不参与常量池）。
      const oldIndex = readOperand(code, operandBase, module.operandWidth);
      const newIndex = oldToNew[oldIndex];
      if (newIndex === undefined) {
        throw new Error(
          `constant pool shuffle error: index out of range: ${oldIndex}`,
        );
      }
      writeOperand(code, operandBase, newIndex, module.operandWidth);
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
  const opcodeWidth: OpcodeWidth = module.opcodeWidth;
  let pos = 0;
  while (pos < code.length) {
    const op =
      opcodeWidth === 1 ? code[pos]! : code[pos]! | (code[pos + 1]! << 8);
    used.add(op);
    pos += instructionSize(
      op,
      module.targetWidth,
      module.operandWidth,
      opcodeWidth,
    );
  }
  return used;
}
