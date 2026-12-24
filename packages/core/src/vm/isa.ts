/**
 * 寄存器式 VM 的逻辑指令集。
 *
 * 每条指令显式写目的寄存器；所有逻辑操作数（寄存器 / 槽位 / 常量索引 /
 * 函数索引 / 绝对跳转目标 / 数量）统一为 u16 小端。指令编号写入 v18
 * 容器头部（opcodeCount）作为格式契约，必须与 vm/transform.ts 的宽度表同步。
 */

export const ROP = {
  NOP: 0,
  LD_CONST: 1,
  LD_UNDEFINED: 2,
  MOV: 3,
  LOAD_LOCAL: 4,
  STORE_LOCAL: 5,
  INIT_BINDING: 6,
  MARK_TDZ: 7,
  MARK_CONST: 8,
  COPY_LOCAL: 9,

  ADD: 10,
  SUB: 11,
  MUL: 12,
  DIV: 13,
  MOD: 14,
  EXP: 15,
  BIT_AND: 16,
  BIT_OR: 17,
  BIT_XOR: 18,
  SHL: 19,
  SHR: 20,
  USHR: 21,
  EQ: 22,
  NEQ: 23,
  SEQ: 24,
  SNEQ: 25,
  LT: 26,
  GT: 27,
  LE: 28,
  GE: 29,
  IN: 30,
  INSTANCEOF: 31,
  BIN_CONST: 32,

  NEG: 33,
  NOT: 34,
  BIT_NOT: 35,
  TYPEOF: 36,
  VOID: 37,
  TO_NUMERIC: 38,
  INC_NUMERIC: 39,
  DEC_NUMERIC: 40,
  TO_PROPERTY_KEY: 41,

  JUMP: 42,
  JUMP_IF_FALSE: 43,
  CMP_BRANCH: 44,

  GET_PROP_CONST: 45,
  GET_PROP: 46,
  SET_PROP: 47,
  NEW_OBJECT: 48,
  MAKE_ARRAY: 49,
  MAKE_OBJECT: 50,
  DEFINE_DATA_PROPERTY: 51,
  ARRAY_PUSH: 52,

  LOAD_GLOBAL: 53,
  LOAD_THIS: 54,
  CALL: 55,
  RETURN: 56,
  THROW: 57,
  HALT: 58,
  LOAD_UP: 59,
  STORE_UP: 60,
  MAKE_CLOSURE: 61,
  ITERATOR_OPEN: 62,
  ITERATOR_NEXT: 63,
  GET_ITERATOR: 64,
  ITERATOR_STEP: 65,
  ITERATOR_CLOSE: 66,
  ITERATOR_CLOSE_THROW: 67,
  DEFINE_FIELD: 68,
  MAKE_METHOD: 69,
  SET_FUNCTION_NAME: 70,
  LOAD_ARGUMENTS: 71,
  REST: 72,
  GET_PROTO: 73,
  MAKE_CLASS: 74,
  MAKE_DERIVED_CLASS: 75,
  CHECK_CONSTRUCTOR: 76,
  SET_HANDLE_BRAND: 77,
  INIT_BRAND: 78,
  GET_PRIV: 79,
  SET_PRIV: 80,
  INIT_PRIV: 81,
  HAS_PRIVATE: 82,
  BRAND_CHECK: 83,
  LOAD_HOME: 84,
  CONSTRUCT: 85,
  SUPER_CALL: 86,
  SUPER_CHECK_THIS: 87,
  SET_CONSTRUCT_RESULT: 88,
  NEW_ARRAY: 89,
  COPY_DATA_EXCLUDED: 90,
  FOR_IN_KEYS: 91,
  USING: 92,
  DISPOSE: 93,
  CHECK_DISPOSE_ERROR: 94,
  REFRESH_BINDING: 95,
  LOAD_LOCAL_OPTIONAL: 96,
  PROLOGUE_END: 97,
  AWAIT: 98,
  YIELD: 99,
  YIELD_DELEGATE: 100,
  ASYNC_FROM_SYNC: 101,
  DECLARE_GLOBAL_VAR: 102,
  DECLARE_GLOBAL_LEX: 103,
  SET_GLOBAL_VAR: 104,
  RESOLVE_GLOBAL: 105,
  SET_GLOBAL_REF: 106,
  TYPEOF_GLOBAL: 107,
  DELETE_GLOBAL: 108,
  LOAD_IMPORT_META: 109,
  DYNAMIC_IMPORT: 110,
  DELETE: 111,
  PREPARE_REF_KEY: 112,

  LOAD_NEW_TARGET: 113,
  SUPER_GET: 114,
  SUPER_SET: 115,
  MAKE_ACCESSOR: 116,
  LOAD_DYNAMIC_HOME: 117,
  GET_PRIV_STATIC: 118,
  SET_PRIV_STATIC: 119,
  INIT_PRIV_STATIC: 120,
  INIT_FN_NAME: 121,
  LOAD_TEMPLATE_CACHE: 122,
  STORE_TEMPLATE_CACHE: 123,
  MAKE_TEMPLATE_OBJECT: 124,
  SET_PROTO_LITERAL: 125,
  SUPER_CONSTRUCT_SPREAD: 126,
  /** 属性复合赋值（常量右操作数）：kind, targetSlot, keyConst, valueConst。 */
  ACCUM_PROP_CONST: 127,
  /** 属性复合赋值（局部右操作数）：kind, targetSlot, keyConst, sourceSlot。 */
  ACCUM_PROP_LOCAL: 128,
  /** 一元 + 的 ToNumber 转换：BigInt / Symbol 抛 TypeError。 */
  TO_NUMBER: 129,
  /** 局部槽位复合赋值：kind, targetSlot, sourceSlot。 */
  ACCUM_LOCAL: 130,
  /** 局部槽位自增 / 自减：kind(0=++ / 1=--), slot。 */
  UPDATE_LOCAL: 131,
  /** 两个槽位比较后条件跳转：kind, firstSlot, secondSlot, target。 */
  CMP_BRANCH_LOCAL: 132,
  /** 槽位自增后与另一槽位比较并条件跳转：kind, firstSlot, secondSlot, target。 */
  INC_CMP_LOCAL: 133,
  /** 槽位 += base[index]：kind, targetSlot, baseSlot, indexSlot。 */
  ACCUM_LOCAL_INDEX_LOCAL: 134,
  /** 槽位复合常量赋值：kind, slot, constIndex。 */
  ACCUM_CONST_LOCAL: 135,
  /** 槽位 += first * second：targetSlot, firstSlot, secondSlot。 */
  ACCUM_LOCAL_MUL: 136,
  /** 槽位与常量比较后条件跳转：kind, firstSlot, constIndex, target。 */
  CMP_LOCAL_CONST: 137,
  /** 槽位与第二槽位属性比较后条件跳转：kind, firstSlot, objectSlot, keyConst, target。 */
  CMP_LOCAL_PROP_CONST: 138,
  /** 槽位自增后与第二槽位属性比较并条件跳转：kind, firstSlot, objectSlot, keyConst, target。 */
  INC_CMP_LOCAL_PROP_CONST: 139,
  /**
   * 融合循环体：累加 + 自增比较 + 回跳。
   * 操作数：subkind, accumKind, a, b, c, cmpKind, firstSlot, secondSlot,
   * keyConst, exitTarget。
   */
  FUSED_LOOP_BODY: 140,
  /** 局部槽位累加属性读取（常量键）：kind, targetSlot, baseSlot, keyConstIndex。 */
  ACCUM_LOCAL_PROP_CONST: 141,
} as const;

export type RegOpcode = (typeof ROP)[keyof typeof ROP];
export const ROPCODE_COUNT = 141;

/** 二元运算种类：同时用于 BIN_CONST 与 CMP_BRANCH。 */
export const BIN_KIND = {
  ADD: 0,
  SUB: 1,
  MUL: 2,
  DIV: 3,
  MOD: 4,
  EXP: 5,
  BIT_AND: 6,
  BIT_OR: 7,
  BIT_XOR: 8,
  SHL: 9,
  SHR: 10,
  USHR: 11,
  SEQ: 12,
  SNEQ: 13,
  EQ: 14,
  NEQ: 15,
  LT: 16,
  GT: 17,
  LE: 18,
  GE: 19,
  IN: 20,
  INSTANCEOF: 21,
} as const;

export type BinKind = (typeof BIN_KIND)[keyof typeof BIN_KIND];
