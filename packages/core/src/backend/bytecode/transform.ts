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
import { instructionSize, isOpcode, OP, OPCODE_INFO } from "./isa.js";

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
  let pos = 0;
  while (pos < code.length) {
    const op = code[pos]!;
    const size = instructionSize(op, module.targetWidth, module.operandWidth);
    const operand = isOpcode(op) ? OPCODE_INFO[op].operand : undefined;
    if (operand === "const" || operand === "name") {
      const oldIndex = readOperand(code, pos + 1, module.operandWidth);
      const newIndex = oldToNew[oldIndex];
      if (newIndex === undefined) {
        throw new Error(
          `constant pool shuffle error: index out of range: ${oldIndex}`,
        );
      }
      writeOperand(code, pos + 1, newIndex, module.operandWidth);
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
    pos += instructionSize(op, module.targetWidth, module.operandWidth);
  }
  return used;
}

/** 可由 Runtime 特性处理器按需裁剪的特性集合。 */
export interface RuntimeFeatureSet {
  /** 定义 class / 使用私有成员：需要类特性处理器。 */
  classes: boolean;
  /** 使用迭代协议（for-of / for-await / 展开 / 解构）：需要迭代器特性处理器。 */
  iterators: boolean;
  /** 使用 class 方法 / 访问器 / 字段，或对象字面量方法中的 super。 */
  methods: boolean;
}

/** 仅在定义 class / 私有成员时才发射的 Opcode。 */
const CLASS_ONLY_OPCODES: readonly number[] = [
  OP.MAKE_CLASS,
  OP.MAKE_DERIVED_CLASS,
  OP.GET_PRIV,
  OP.SET_PRIV,
  OP.GET_PRIV_STATIC,
  OP.SET_PRIV_STATIC,
  OP.INIT_PRIV,
  OP.SET_HANDLE_BRAND,
  OP.INIT_BRAND,
  OP.BRAND_CHECK,
];

/** 仅在需要迭代协议时才发射的 Opcode。 */
const ITERATOR_OPCODES: readonly number[] = [
  OP.GET_ITERATOR,
  OP.ITERATOR_STEP,
  OP.ITERATOR_CLOSE,
  OP.ITERATOR_CLOSE_THROW,
];

/** 仅在需要 class 方法 / 访问器 / 字段 / super 时才发射的 Opcode。 */
const METHOD_OPCODES: readonly number[] = [
  OP.LOAD_HOME,
  OP.MAKE_METHOD,
  OP.GET_PROTO,
  OP.SUPER_GET,
  OP.MAKE_ACCESSOR,
  OP.DEFINE_FIELD,
  OP.SUPER_SET,
];

/** 按实际使用的 Opcode 推断所需 Runtime 特性（用于选择精简运行时）。 */
export function collectRuntimeFeatures(
  module: BytecodeModule,
): RuntimeFeatureSet {
  const used = collectUsedOpcodes(module);
  return {
    classes: CLASS_ONLY_OPCODES.some((op) => used.has(op)),
    iterators: ITERATOR_OPCODES.some((op) => used.has(op)),
    methods: METHOD_OPCODES.some((op) => used.has(op)),
  };
}
