/**
 * 寄存器模块的静态分析：指令宽度表、Opcode 使用集合与结构校验。
 *
 * 裁剪入口按模块实际用到的 Opcode 集合工作；宽度表与 lower/assembler 的
 * 定长编码一一对应，任何新增指令都必须同步更新，否则校验脚本会报错。
 */

import { ROP, ROPCODE_COUNT } from "./isa.js";
import type { RegModule } from "./module.js";

/**
 * 各逻辑 Opcode 的操作数字节数（不含 1 字节 Opcode 本身）。
 *
 * 所有操作数统一为 16 位（每个逻辑字段 2 字节），因此寄存器、槽位、跳转与
 * 常量索引都使用同一套读取规则，单函数不再受 255 个寄存器 / 槽位限制。
 */
export const REG_OPERAND_BYTES: readonly number[] = (() => {
  const sizes = new Array<number>(ROPCODE_COUNT).fill(Number.NaN);
  const set = (op: number, operands: number): void => {
    sizes[op] = operands * 2;
  };
  set(ROP.NOP, 0);
  set(ROP.LD_CONST, 2);
  set(ROP.LD_UNDEFINED, 1);
  set(ROP.MOV, 2);
  set(ROP.LOAD_LOCAL, 2);
  set(ROP.STORE_LOCAL, 2);
  set(ROP.INIT_BINDING, 2);
  set(ROP.MARK_TDZ, 1);
  set(ROP.MARK_CONST, 1);
  set(ROP.COPY_LOCAL, 2);
  for (let op = ROP.ADD; op <= ROP.INSTANCEOF; op++) set(op, 3);
  set(ROP.BIN_CONST, 4);
  for (let op = ROP.NEG; op <= ROP.TO_PROPERTY_KEY; op++) set(op, 2);
  set(ROP.TO_NUMBER, 2);
  set(ROP.JUMP, 1);
  set(ROP.JUMP_IF_FALSE, 2);
  set(ROP.CMP_BRANCH, 4);
  set(ROP.GET_PROP_CONST, 3);
  set(ROP.GET_PROP, 3);
  set(ROP.SET_PROP, 3);
  set(ROP.NEW_OBJECT, 1);
  set(ROP.MAKE_ARRAY, 3);
  set(ROP.MAKE_OBJECT, 3);
  set(ROP.DEFINE_DATA_PROPERTY, 3);
  set(ROP.ARRAY_PUSH, 2);
  set(ROP.LOAD_GLOBAL, 2);
  set(ROP.LOAD_THIS, 1);
  set(ROP.CALL, 5);
  set(ROP.RETURN, 1);
  set(ROP.THROW, 1);
  set(ROP.HALT, 0);
  set(ROP.LOAD_UP, 3);
  set(ROP.STORE_UP, 3);
  set(ROP.MAKE_CLOSURE, 2);
  set(ROP.ITERATOR_OPEN, 2);
  set(ROP.ITERATOR_NEXT, 4);
  set(ROP.GET_ITERATOR, 2);
  set(ROP.ITERATOR_STEP, 2);
  set(ROP.ITERATOR_CLOSE, 1);
  set(ROP.ITERATOR_CLOSE_THROW, 1);
  set(ROP.DEFINE_FIELD, 3);
  set(ROP.MAKE_METHOD, 3);
  set(ROP.SET_FUNCTION_NAME, 2);
  set(ROP.LOAD_ARGUMENTS, 1);
  set(ROP.REST, 2);
  set(ROP.GET_PROTO, 2);
  set(ROP.MAKE_CLASS, 3);
  set(ROP.MAKE_DERIVED_CLASS, 4);
  set(ROP.CHECK_CONSTRUCTOR, 1);
  set(ROP.SET_HANDLE_BRAND, 2);
  set(ROP.INIT_BRAND, 0);
  set(ROP.GET_PRIV, 3);
  set(ROP.SET_PRIV, 3);
  set(ROP.INIT_PRIV, 3);
  set(ROP.HAS_PRIVATE, 3);
  set(ROP.BRAND_CHECK, 2);
  set(ROP.LOAD_HOME, 1);
  set(ROP.CONSTRUCT, 4);
  set(ROP.SUPER_CALL, 5);
  set(ROP.SUPER_CHECK_THIS, 0);
  set(ROP.SET_CONSTRUCT_RESULT, 1);
  set(ROP.NEW_ARRAY, 2);
  set(ROP.COPY_DATA_EXCLUDED, 4);
  set(ROP.FOR_IN_KEYS, 2);
  set(ROP.USING, 3);
  set(ROP.DISPOSE, 3);
  set(ROP.CHECK_DISPOSE_ERROR, 0);
  set(ROP.REFRESH_BINDING, 1);
  set(ROP.LOAD_LOCAL_OPTIONAL, 2);
  set(ROP.PROLOGUE_END, 0);
  set(ROP.AWAIT, 2);
  set(ROP.YIELD, 2);
  set(ROP.YIELD_DELEGATE, 2);
  set(ROP.ASYNC_FROM_SYNC, 2);
  set(ROP.DECLARE_GLOBAL_VAR, 1);
  set(ROP.DECLARE_GLOBAL_LEX, 2);
  set(ROP.SET_GLOBAL_VAR, 2);
  set(ROP.RESOLVE_GLOBAL, 2);
  set(ROP.SET_GLOBAL_REF, 3);
  set(ROP.TYPEOF_GLOBAL, 2);
  set(ROP.DELETE_GLOBAL, 2);
  set(ROP.LOAD_IMPORT_META, 1);
  set(ROP.DYNAMIC_IMPORT, 3);
  set(ROP.DELETE, 3);
  set(ROP.PREPARE_REF_KEY, 3);
  set(ROP.LOAD_NEW_TARGET, 1);
  set(ROP.SUPER_GET, 3);
  set(ROP.SUPER_SET, 3);
  set(ROP.MAKE_ACCESSOR, 3);
  set(ROP.LOAD_DYNAMIC_HOME, 1);
  set(ROP.GET_PRIV_STATIC, 3);
  set(ROP.SET_PRIV_STATIC, 2);
  set(ROP.INIT_PRIV_STATIC, 3);
  set(ROP.INIT_FN_NAME, 1);
  set(ROP.LOAD_TEMPLATE_CACHE, 2);
  set(ROP.STORE_TEMPLATE_CACHE, 2);
  set(ROP.MAKE_TEMPLATE_OBJECT, 3);
  set(ROP.SET_PROTO_LITERAL, 2);
  set(ROP.SUPER_CONSTRUCT_SPREAD, 3);
  set(ROP.ACCUM_PROP_CONST, 4);
  set(ROP.ACCUM_PROP_LOCAL, 4);
  set(ROP.ACCUM_LOCAL, 3);
  set(ROP.UPDATE_LOCAL, 2);
  set(ROP.CMP_BRANCH_LOCAL, 4);
  set(ROP.INC_CMP_LOCAL, 4);
  set(ROP.ACCUM_LOCAL_INDEX_LOCAL, 4);
  set(ROP.ACCUM_LOCAL_PROP_CONST, 4);
  set(ROP.ACCUM_CONST_LOCAL, 3);
  set(ROP.ACCUM_LOCAL_MUL, 3);
  set(ROP.CMP_LOCAL_CONST, 4);
  set(ROP.CMP_LOCAL_PROP_CONST, 5);
  set(ROP.INC_CMP_LOCAL_PROP_CONST, 5);
  set(ROP.FUSED_LOOP_BODY, 10);
  return sizes;
})();

/** 单条逻辑指令的完整字节数（Opcode + 操作数）。 */
export function regInstructionSize(op: number): number {
  const operandBytes = REG_OPERAND_BYTES[op];
  if (operandBytes === undefined || Number.isNaN(operandBytes)) {
    throw new Error(`Byteveil VM: unknown opcode ${op}`);
  }
  return 1 + operandBytes;
}

/** 扫描模块实际使用的逻辑 Opcode 集合（用于按模块裁剪运行时）。 */
export function collectUsedRegOpcodes(module: RegModule): Set<number> {
  const used = new Set<number>();
  for (const fn of module.functions) {
    const code = fn.code;
    let pos = 0;
    while (pos < code.length) {
      const op = code[pos]!;
      const size = regInstructionSize(op);
      if (pos + size > code.length) {
        throw new Error(
          `Byteveil VM: truncated instruction at byte ${pos} (opcode ${op})`,
        );
      }
      used.add(op);
      pos += size;
    }
  }
  return used;
}

/**
 * 校验模块的基本结构：指令边界、常量索引与跳转目标。
 * 传入 `allowedOpcodes` 时用作运行时 Opcode 子集裁剪校验：
 * 模块用到白名单之外的指令会在加载期明确报错。
 */
export function validateRegModule(
  module: RegModule,
  allowedOpcodes?: ReadonlySet<number>,
): void {
  const constantCount = module.constants.length;
  for (let fnId = 0; fnId < module.functions.length; fnId++) {
    const fn = module.functions[fnId]!;
    const code = fn.code;
    const readU16 = (pos: number): number => code[pos]! | (code[pos + 1]! << 8);
    const assertU16Operand = (pos: number, what: string): void => {
      const index = readU16(pos);
      if (index >= constantCount) {
        throw new Error(
          `Byteveil VM: ${what} index ${index} out of range in function #${fnId}`,
        );
      }
    };
    const assertJumpTarget = (pos: number): void => {
      const target = readU16(pos);
      if (target > code.length) {
        throw new Error(
          `Byteveil VM: jump target ${target} out of range in function #${fnId}`,
        );
      }
    };
    let pos = 0;
    while (pos < code.length) {
      const op = code[pos]!;
      const size = regInstructionSize(op);
      if (pos + size > code.length) {
        throw new Error(
          `Byteveil VM: truncated instruction at byte ${pos} in function #${fnId}`,
        );
      }
      const operand = pos + 1;
      switch (op) {
        case ROP.LD_CONST:
          assertU16Operand(operand + 2, "constant");
          break;
        case ROP.BIN_CONST:
          assertU16Operand(operand + 6, "constant");
          break;
        case ROP.GET_PROP_CONST:
          assertU16Operand(operand + 4, "constant");
          break;
        case ROP.MAKE_CLOSURE:
        case ROP.MAKE_METHOD:
        case ROP.MAKE_ACCESSOR:
        case ROP.MAKE_CLASS:
        case ROP.MAKE_DERIVED_CLASS: {
          const fid = readU16(operand + 2);
          if (fid !== 0xffff && fid >= module.functions.length) {
            throw new Error(
              `Byteveil VM: function index ${fid} out of range in function #${fnId}`,
            );
          }
          break;
        }
        case ROP.LOAD_GLOBAL:
        case ROP.SET_FUNCTION_NAME:
        case ROP.DELETE_GLOBAL:
          assertU16Operand(operand + 2, "constant");
          break;
        case ROP.DECLARE_GLOBAL_VAR:
        case ROP.DECLARE_GLOBAL_LEX:
          assertU16Operand(operand, "constant");
          break;
        case ROP.SET_GLOBAL_VAR:
        case ROP.RESOLVE_GLOBAL:
          assertU16Operand(operand + 2, "constant");
          break;
        case ROP.SET_GLOBAL_REF:
          assertU16Operand(operand + 4, "constant");
          break;
        case ROP.JUMP:
          assertJumpTarget(operand);
          break;
        case ROP.JUMP_IF_FALSE:
          assertJumpTarget(operand + 2);
          break;
        case ROP.CMP_BRANCH:
          assertJumpTarget(operand + 6);
          break;
        case ROP.LOAD_TEMPLATE_CACHE:
        case ROP.STORE_TEMPLATE_CACHE:
          assertU16Operand(operand + 2, "template site");
          break;
        case ROP.ACCUM_PROP_CONST:
          assertU16Operand(operand + 4, "accum key");
          assertU16Operand(operand + 6, "accum value");
          break;
        case ROP.ACCUM_PROP_LOCAL:
          assertU16Operand(operand + 4, "accum key");
          break;
        case ROP.ACCUM_CONST_LOCAL:
          assertU16Operand(operand + 4, "accum value");
          break;
        case ROP.CMP_BRANCH_LOCAL:
        case ROP.INC_CMP_LOCAL:
        case ROP.CMP_LOCAL_CONST:
        case ROP.CMP_LOCAL_PROP_CONST:
        case ROP.INC_CMP_LOCAL_PROP_CONST:
          if (op === ROP.CMP_LOCAL_CONST) {
            assertU16Operand(operand + 4, "compare constant");
            assertJumpTarget(operand + 6);
          } else if (
            op === ROP.CMP_LOCAL_PROP_CONST ||
            op === ROP.INC_CMP_LOCAL_PROP_CONST
          ) {
            assertU16Operand(operand + 6, "compare key");
            assertJumpTarget(operand + 8);
          } else {
            assertJumpTarget(operand + 6);
          }
          break;
        case ROP.FUSED_LOOP_BODY: {
          const subkind = readU16(operand);
          const accumSubkind = subkind & 3;
          if (accumSubkind < 0 || accumSubkind > 3) {
            throw new Error(
              `Byteveil VM: invalid fused loop subkind ${subkind} in function #${fnId}`,
            );
          }
          if (accumSubkind === 2) {
            assertU16Operand(operand + 6, "fused const");
          } else if (accumSubkind === 1) {
            assertU16Operand(operand + 16, "fused key");
          }
          assertJumpTarget(operand + 18);
          break;
        }
        default:
          break;
      }
      pos += size;
    }
  }
  const used = collectUsedRegOpcodes(module);
  if (allowedOpcodes !== undefined) {
    const missing = [...used]
      .filter((op) => !allowedOpcodes.has(op))
      .sort((a, b) => a - b)
      .map((op) => `opcode(${op})`);
    if (missing.length > 0) {
      throw new Error(
        `Byteveil VM: module uses opcodes excluded from runtime subset: ${missing.join(", ")}`,
      );
    }
  }
}

/** 确定性 PRNG（常量池置换使用该算法）。 */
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

function regConstantOperandPositions(op: number): readonly number[] {
  switch (op) {
    case ROP.LD_CONST:
    case ROP.GET_PROP_CONST:
    case ROP.LOAD_GLOBAL:
    case ROP.SET_FUNCTION_NAME:
    case ROP.SET_GLOBAL_VAR:
    case ROP.RESOLVE_GLOBAL:
    case ROP.DELETE_GLOBAL:
    case ROP.LOAD_TEMPLATE_CACHE:
    case ROP.STORE_TEMPLATE_CACHE:
      return [3];
    case ROP.BIN_CONST:
      return [7];
    case ROP.DECLARE_GLOBAL_VAR:
    case ROP.DECLARE_GLOBAL_LEX:
      return [1];
    case ROP.SET_GLOBAL_REF:
      return [5];
    case ROP.ACCUM_PROP_CONST:
      return [5, 7];
    case ROP.ACCUM_PROP_LOCAL:
      return [5];
    case ROP.ACCUM_CONST_LOCAL:
    case ROP.CMP_LOCAL_CONST:
      return [5];
    case ROP.CMP_LOCAL_PROP_CONST:
    case ROP.INC_CMP_LOCAL_PROP_CONST:
      return [7];
    default:
      return [];
  }
}

/**
 * 常量池布局扰动（寄存器模块）：保持语义，只重排常量并回填指令中的索引。
 * 使用固定 PRNG，保证同一种子可复现同一置换结果。
 */
export function permuteRegConstantPool(
  module: RegModule,
  seed: number,
): RegModule {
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
  const functions = module.functions.map((fn) => {
    const code = Uint8Array.from(fn.code);
    let pos = 0;
    while (pos < code.length) {
      const op = code[pos]!;
      const size = regInstructionSize(op);
      let operandPositions: readonly number[];
      if (op === ROP.FUSED_LOOP_BODY) {
        const subkind = code[pos + 1]! | (code[pos + 2]! << 8);
        operandPositions = subkind === 2 ? [7] : subkind === 1 ? [17] : [];
      } else {
        operandPositions = regConstantOperandPositions(op);
      }
      for (const rel of operandPositions) {
        const at = pos + rel;
        const oldIndex = code[at]! | (code[at + 1]! << 8);
        const newIndex = oldToNew[oldIndex];
        if (newIndex === undefined) {
          throw new Error(
            `Byteveil VM: constant pool shuffle index out of range: ${oldIndex}`,
          );
        }
        code[at] = newIndex & 0xff;
        code[at + 1] = (newIndex >>> 8) & 0xff;
      }
      pos += size;
    }
    return { ...fn, code };
  });
  return {
    ...module,
    constants: perm.map((i) => module.constants[i]!),
    functions,
  };
}
