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
import {
  LAYOUT_CONST,
  LAYOUT_CONST2,
  LAYOUT_CONST_TARGET,
  LAYOUT_CONST_TARGET_I8,
  LAYOUT_NAME,
  LAYOUT_SLOT_CONST2,
  LAYOUT_SLOT_CONST,
  LAYOUT_SLOT_CONST_TARGET,
  LAYOUT_SLOT_CONST_TARGET_I8,
  LAYOUT_SLOT2,
  LAYOUT_SLOT2_CONST,
  LAYOUT_SLOT2_CONST_TARGET,
  LAYOUT_SLOT2_CONST_TARGET_I8,
  LAYOUT_SLOT3,
  LAYOUT_SLOT3_CONST,
  LAYOUT_SLOT3_CONST_TARGET,
  LAYOUT_SLOT3_CONST_TARGET_I8,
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

/**
 * 一条指令中常量池索引位于第几个 u16 操作数。
 *
 * 布局只描述位宽与跳转位置，混合布局（slot + const、slot + slot + const 等）
 * 里常量所在槽位要按指令语义区分；漏掉任何一条都会在常量池重排后读到别的常量。
 */
const PROP_ACCUM_CONST_OPS = new Set<number>([
  OP.GET_PROP_ACCUMULATE_CONST,
  OP.SUB_PROP_ACCUMULATE_CONST,
  OP.MUL_PROP_ACCUMULATE_CONST,
  OP.DIV_PROP_ACCUMULATE_CONST,
  OP.MOD_PROP_ACCUMULATE_CONST,
]);

function constantOperandPositions(
  op: number,
  layout: number,
): readonly number[] {
  switch (layout) {
    case LAYOUT_CONST:
    case LAYOUT_NAME:
    case LAYOUT_CONST_TARGET:
    case LAYOUT_CONST_TARGET_I8:
      return [0];
    case LAYOUT_CONST2:
      return [0, 1];
    case LAYOUT_SLOT_CONST2:
      return [1, 2];
    case LAYOUT_SLOT_CONST:
    case LAYOUT_SLOT_CONST_TARGET:
    case LAYOUT_SLOT_CONST_TARGET_I8:
      return [1];
    case LAYOUT_SLOT2_CONST:
    case LAYOUT_SLOT2_CONST_TARGET:
    case LAYOUT_SLOT2_CONST_TARGET_I8:
      return [2];
    case LAYOUT_SLOT3_CONST_TARGET:
    case LAYOUT_SLOT3_CONST_TARGET_I8:
    case LAYOUT_SLOT3_CONST:
      return [3];
    case LAYOUT_SLOT2:
      // 全局词法声明的第一个操作数是名字索引，其余混合布局的常量都在第二位。
      if (op === OP.DECLARE_GLOBAL_LEXICAL) return [0];
      if (
        op === OP.PLAIN_GET_PROPERTY_LOCAL_CONST ||
        op === OP.PLAIN_GET_PROPERTY_CONST_LOCAL
      ) {
        return [1];
      }
      if (
        op === OP.GET_PROPERTY_LOCAL_CONST ||
        (op >= OP.BIT_AND_CONST_ACCUMULATE_LOCAL &&
          op <= OP.SHIFT_RIGHT_UNSIGNED_CONST_ACCUMULATE_LOCAL)
      ) {
        return [1];
      }
      return [];
    case LAYOUT_SLOT3:
      // 属性复合赋值：第二操作数恒为常量键下标；*_CONST 变体的第三操作数也是常量。
      if (
        op >= OP.GET_PROP_ACCUMULATE_CONST &&
        op <= OP.MOD_PROP_ACCUMULATE_LOCAL
      ) {
        return PROP_ACCUM_CONST_OPS.has(op) ? [1, 2] : [1];
      }
      return [];
    default:
      return [];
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
  let pos = 0;
  while (pos < code.length) {
    const op = code[pos]! | (code[pos + 1]! << 8);
    const size = instructionSize(op, module.targetWidth, module.operandWidth);
    const layout = isOpcode(op) ? opcodeLayout(op) : -1;
    const operandBase = pos + 2;
    for (const operandIndex of constantOperandPositions(op, layout)) {
      const operandPos = operandBase + operandIndex * module.operandWidth;
      const oldIndex = readOperand(code, operandPos, module.operandWidth);
      const newIndex = oldToNew[oldIndex];
      if (newIndex === undefined) {
        throw new Error(
          `constant pool shuffle error: index out of range: ${oldIndex}`,
        );
      }
      writeOperand(code, operandPos, newIndex, module.operandWidth);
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
    const op = code[pos]! | (code[pos + 1]! << 8);
    used.add(op);
    pos += instructionSize(op, module.targetWidth, module.operandWidth);
  }
  return used;
}
