/**
 * 逻辑 Opcode 的**数值层**：编号、操作数形状、编码长度。
 *
 * 这一层被运行时直接引用（`decoder` / `opcode-map`），所以它**不含任何名字或
 * 语义字符串**：数组下标即逻辑编号，元素是 `LAYOUT_*` 数字。名字、特性归属、
 * 反汇编用的文字标签都在 `isa.ts`——那个模块只服务编译器与工具，不进运行时包。
 *
 * 为什么分成两层：整个 ISA 元数据（197 条 name/operand/owner 字符串）约 34 KB，
 * 原先因为 `decoder` 需要「这条指令多长、跳转目标在哪」而被整包拖进运行时。
 * 运行时真正需要的只有「长度 + 跳转形状」，用一张 199 字节的布局表就够了。
 * 分层后 `scripts/check-runtime-strings.mjs` 会守住这条边界（运行时包里不允许
 * 出现任何 opcode 名字）。
 */

/** 无操作数。 */
export const LAYOUT_NONE = 0;
/** 一个 u16 槽位。 */
export const LAYOUT_SLOT = 1;
/** 一个 u16 常量池下标。 */
export const LAYOUT_CONST = 2;
/** 一个 u16 全局名下标（常量池里的字符串）。 */
export const LAYOUT_NAME = 3;
/** 一个 u16 计数（调用实参个数、数组 / 对象字面量元素个数）。 */
export const LAYOUT_ARGC = 4;
/** 两个 u16（两槽位 / 槽位 + 常量下标 / 环境深度 + 槽位，含义由指令决定）。 */
export const LAYOUT_SLOT2 = 5;
/** 三个 u16（累加目标 + 接收者 + 索引）。 */
export const LAYOUT_SLOT3 = 6;
/** 绝对跳转目标：宽度由模块的 `targetWidth` 决定（2 或 4 字节，无符号）。 */
export const LAYOUT_TARGET = 7;
/** 相对跳转：i8，相对「操作数结束位置」。 */
export const LAYOUT_TARGET_I8 = 8;
/** 构造器函数编号：固定 u32（可能为 NO_NAME）。 */
export const LAYOUT_CTOR = 9;
/** 两个 u16 + 绝对跳转目标。 */
export const LAYOUT_SLOT2_TARGET = 10;
/** 两个 u16 + i8 相对跳转。 */
export const LAYOUT_SLOT2_TARGET_I8 = 11;
/** 两个 u16 + 常量池下标 + 绝对跳转目标。 */
export const LAYOUT_SLOT2_CONST_TARGET = 12;
/** 两个 u16 + 常量池下标 + i8 相对跳转。 */
export const LAYOUT_SLOT2_CONST_TARGET_I8 = 13;
/** 空闲编号（编号空间里未使用的槽，`isOpcode` 判否）。 */
export const LAYOUT_INVALID = 255;

/**
 * 逻辑编号 → 操作数形状。下标即编号，所以数组长度就是编号空间大小。
 *
 * 每一行末尾的注释是给评审用的：改编号 / 改形状时能直接看出影响哪条指令。
 * 运行时不读这些注释，也不读名字——它只按下标取 `LAYOUT_*`。
 */
export const OPCODE_LAYOUT: readonly number[] = [
  /*   0 NOP                        */ LAYOUT_NONE,
  /*   1 PUSH_CONST                 */ LAYOUT_CONST,
  /*   2 PUSH_UNDEFINED             */ LAYOUT_NONE,
  /*   3 LOAD_LOCAL                 */ LAYOUT_SLOT,
  /*   4 STORE_LOCAL                */ LAYOUT_SLOT,
  /*   5 LOAD_GLOBAL                */ LAYOUT_NAME,
  /*   6 GET_PROPERTY                   */ LAYOUT_NONE,
  /*   7 SET_PROPERTY                   */ LAYOUT_NONE,
  /*   8 DUP                        */ LAYOUT_NONE,
  /*   9 POP                        */ LAYOUT_NONE,
  /*  10 ADD                        */ LAYOUT_NONE,
  /*  11 SUB                        */ LAYOUT_NONE,
  /*  12 MUL                        */ LAYOUT_NONE,
  /*  13 DIV                        */ LAYOUT_NONE,
  /*  14 EQUAL_STRICT                  */ LAYOUT_NONE,
  /*  15 LESS_THAN                         */ LAYOUT_NONE,
  /*  16 NOT                        */ LAYOUT_NONE,
  /*  17 NEGATE                        */ LAYOUT_NONE,
  /*  18 JUMP                       */ LAYOUT_TARGET,
  /*  19 JUMP_IF_FALSE              */ LAYOUT_TARGET,
  /*  20 CALL                       */ LAYOUT_ARGC,
  /*  21 RETURN                     */ LAYOUT_NONE,
  /*  22 THROW                      */ LAYOUT_NONE,
  /*  23 HALT                       */ LAYOUT_NONE,
  /*  24 MOD                        */ LAYOUT_NONE,
  /*  25 NOT_EQUAL_STRICT                 */ LAYOUT_NONE,
  /*  26 EQUAL_LOOSE                         */ LAYOUT_NONE,
  /*  27 NOT_EQUAL_LOOSE                        */ LAYOUT_NONE,
  /*  28 GREATER_THAN                         */ LAYOUT_NONE,
  /*  29 LESS_EQUAL                        */ LAYOUT_NONE,
  /*  30 GREATER_EQUAL                        */ LAYOUT_NONE,
  /*  31 LOAD_THIS                  */ LAYOUT_NONE,
  /*  32 NEW_OBJECT                 */ LAYOUT_NONE,
  /*  33 NEW_ARRAY                  */ LAYOUT_ARGC,
  /*  34 TYPEOF                     */ LAYOUT_NONE,
  /*  35 VOID                       */ LAYOUT_NONE,
  /*  36 LOAD_UPVALUE                    */ LAYOUT_SLOT2,
  /*  37 STORE_UPVALUE                   */ LAYOUT_SLOT2,
  /*  38 MAKE_CLOSURE               */ LAYOUT_ARGC,
  /*  39 REST                       */ LAYOUT_ARGC,
  /*  40 MAKE_CLASS                 */ LAYOUT_CTOR,
  /*  41 CONSTRUCT                  */ LAYOUT_ARGC,
  /*  42 AWAIT                      */ LAYOUT_NONE,
  /*  43 ADD_CONST                  */ LAYOUT_CONST,
  /*  44 SUB_CONST                  */ LAYOUT_CONST,
  /*  45 MUL_CONST                  */ LAYOUT_CONST,
  /*  46 DIV_CONST                  */ LAYOUT_CONST,
  /*  47 MOD_CONST                  */ LAYOUT_CONST,
  /*  48 BITWISE_AND                    */ LAYOUT_NONE,
  /*  49 BITWISE_OR                     */ LAYOUT_NONE,
  /*  50 BITWISE_XOR                    */ LAYOUT_NONE,
  /*  51 SHIFT_LEFT                        */ LAYOUT_NONE,
  /*  52 SHIFT_RIGHT                        */ LAYOUT_NONE,
  /*  53 SHIFT_RIGHT_UNSIGNED                       */ LAYOUT_NONE,
  /*  54 BITWISE_NOT                    */ LAYOUT_NONE,
  /*  55 INSTANCEOF                 */ LAYOUT_NONE,
  /*  56 IN                         */ LAYOUT_NONE,
  /*  57 DELETE                     */ LAYOUT_NONE,
  /*  58 LOAD_ARGUMENTS             */ LAYOUT_NONE,
  /*  59 EXP                        */ LAYOUT_NONE,
  /*  60 TO_NUMBER                  */ LAYOUT_NONE,
  /*  61 YIELD                      */ LAYOUT_NONE,
  /*  62 LOAD_HOME_OBJECT                  */ LAYOUT_NONE,
  /*  63 MAKE_METHOD                */ LAYOUT_ARGC,
  /*  64 GET_PROTOTYPE                  */ LAYOUT_NONE,
  /*  65 MAKE_DERIVED_CLASS         */ LAYOUT_CTOR,
  /*  66 GET_PRIVATE                   */ LAYOUT_SLOT,
  /*  67 SET_PRIVATE                   */ LAYOUT_SLOT,
  /*  68 GET_PRIVATE_STATIC            */ LAYOUT_SLOT,
  /*  69 SET_PRIVATE_STATIC            */ LAYOUT_SLOT,
  /*  70 USING                      */ LAYOUT_SLOT,
  /*  71 DISPOSE                    */ LAYOUT_SLOT,
  /*  72 LOAD_NEW_TARGET            */ LAYOUT_NONE,
  /*  73 SUPER_CALL                 */ LAYOUT_SLOT,
  /*  74 YIELD_DELEGATE             */ LAYOUT_NONE,
  /*  75 LOAD_IMPORT_META           */ LAYOUT_NONE,
  /*  76 DYNAMIC_IMPORT             */ LAYOUT_SLOT,
  /*  77 TYPEOF_GLOBAL              */ LAYOUT_NONE,
  /*  78 SUPER_GET                  */ LAYOUT_NONE,
  /*  79 MAKE_ACCESSOR              */ LAYOUT_SLOT,
  /*  80 LOAD_DYNAMIC_HOME_OBJECT          */ LAYOUT_NONE,
  /*  81 GET_ITERATOR               */ LAYOUT_NONE,
  /*  82 ITERATOR_STEP              */ LAYOUT_NONE,
  /*  83 ITERATOR_CLOSE             */ LAYOUT_NONE,
  /*  84 SET_CONSTRUCT_RESULT       */ LAYOUT_NONE,
  /*  85 CONSTRUCT_SPREAD           */ LAYOUT_NONE,
  /*  86 INIT_PRIVATE                  */ LAYOUT_SLOT,
  /*  87 ITERATOR_CLOSE_THROW       */ LAYOUT_NONE,
  /*  88 TO_PROPERTY_KEY            */ LAYOUT_NONE,
  /*  89 DEFINE_FIELD               */ LAYOUT_NONE,
  /*  90 SET_HANDLE_BRAND           */ LAYOUT_NONE,
  /*  91 INIT_BRAND                 */ LAYOUT_NONE,
  /*  92 BRAND_CHECK                */ LAYOUT_ARGC,
  /*  93 COPY_LOCAL                 */ LAYOUT_SLOT2,
  /*  94 GET_PROPERTY_CONST             */ LAYOUT_CONST,
  /*  95 LOAD_LOCAL_PAIR                */ LAYOUT_SLOT2,
  /*  96 JUMP_SHORT                 */ LAYOUT_TARGET_I8,
  /*  97 JUMP_IF_FALSE_SHORT        */ LAYOUT_TARGET_I8,
  /*  98 SUPER_SET                  */ LAYOUT_NONE,
  /*  99 MARK_CONSTANT_BINDING                 */ LAYOUT_SLOT,
  /* 100 HAS_PRIVATE                   */ LAYOUT_SLOT,
  /* 101 SUPER_CHECK_THIS           */ LAYOUT_NONE,
  /* 102 CHECK_DISPOSE_ERROR        */ LAYOUT_NONE,
  /* 103 REFRESH_BINDING            */ LAYOUT_SLOT,
  /* 104 MARK_TEMPORAL_DEAD_ZONE                   */ LAYOUT_SLOT,
  /* 105 INIT_BINDING               */ LAYOUT_SLOT,
  /* 106 CHECK_CONSTRUCTOR          */ LAYOUT_NONE,
  /* 107 FOR_IN_KEYS                */ LAYOUT_NONE,
  /* 108 INIT_FUNCTION_NAME               */ LAYOUT_SLOT,
  /* 109 TO_NUMERIC                 */ LAYOUT_NONE,
  /* 110 INCREMENT_NUMERIC                */ LAYOUT_NONE,
  /* 111 DECREMENT_NUMERIC                */ LAYOUT_NONE,
  /* 112 LOAD_TEMPLATE_CACHE        */ LAYOUT_CONST,
  /* 113 STORE_TEMPLATE_CACHE       */ LAYOUT_CONST,
  /* 114 MAKE_TEMPLATE_OBJECT       */ LAYOUT_NONE,
  /* 115 ADD_LOCALS                 */ LAYOUT_SLOT2,
  /* 116 LOAD_LOCAL_OPTIONAL        */ LAYOUT_SLOT,
  /* 117 DECLARE_GLOBAL_VAR         */ LAYOUT_NAME,
  /* 118 SET_GLOBAL_VAR             */ LAYOUT_NAME,
  /* 119 SET_PROTOTYPE_LITERAL          */ LAYOUT_NONE,
  /* 120 SUB_LOCALS                 */ LAYOUT_SLOT2,
  /* 121 MUL_LOCALS                 */ LAYOUT_SLOT2,
  /* 122 MAKE_ARRAY                 */ LAYOUT_ARGC,
  /* 123 MAKE_OBJECT                */ LAYOUT_ARGC,
  /* 124 DEFINE_DATA_PROPERTY       */ LAYOUT_NONE,
  /* 125 ARRAY_PUSH                 */ LAYOUT_NONE,
  /* 126 SET_FUNCTION_NAME          */ LAYOUT_CONST,
  /* 127 空闲编号                       */ LAYOUT_INVALID,
  /* 128 COPY_DATA_PROPERTIES_EXCLUDED         */ LAYOUT_ARGC,
  /* 129 空闲编号                       */ LAYOUT_INVALID,
  /* 130 DECLARE_GLOBAL_LEXICAL         */ LAYOUT_SLOT2,
  /* 131 ASYNC_FROM_SYNC            */ LAYOUT_NONE,
  /* 132 PREPARE_REFERENCE_KEY            */ LAYOUT_NONE,
  /* 133 INIT_PRIVATE_STATIC           */ LAYOUT_SLOT,
  /* 134 RESOLVE_GLOBAL             */ LAYOUT_NAME,
  /* 135 SET_GLOBAL_REFERENCE             */ LAYOUT_NAME,
  /* 136 INCREMENT_LOCAL                  */ LAYOUT_SLOT,
  /* 137 DECREMENT_LOCAL                  */ LAYOUT_SLOT,
  /* 138 CMP_LESS_THAN_LOCALS_SHORT        */ LAYOUT_SLOT2_TARGET_I8,
  /* 139 CMP_LESS_THAN_LOCALS              */ LAYOUT_SLOT2_TARGET,
  /* 140 CMP_GREATER_THAN_LOCALS_SHORT        */ LAYOUT_SLOT2_TARGET_I8,
  /* 141 CMP_GREATER_THAN_LOCALS              */ LAYOUT_SLOT2_TARGET,
  /* 142 CMP_LESS_EQUAL_LOCALS_SHORT        */ LAYOUT_SLOT2_TARGET_I8,
  /* 143 CMP_LESS_EQUAL_LOCALS              */ LAYOUT_SLOT2_TARGET,
  /* 144 CMP_GREATER_EQUAL_LOCALS_SHORT        */ LAYOUT_SLOT2_TARGET_I8,
  /* 145 CMP_GREATER_EQUAL_LOCALS              */ LAYOUT_SLOT2_TARGET,
  /* 146 CMP_STRICT_EQUAL_LOCALS_SHORT       */ LAYOUT_SLOT2_TARGET_I8,
  /* 147 CMP_STRICT_EQUAL_LOCALS             */ LAYOUT_SLOT2_TARGET,
  /* 148 CMP_STRICT_NOT_EQUAL_LOCALS_SHORT       */ LAYOUT_SLOT2_TARGET_I8,
  /* 149 CMP_STRICT_NOT_EQUAL_LOCALS             */ LAYOUT_SLOT2_TARGET,
  /* 150 CMP_LOOSE_EQUAL_LOCALS_SHORT        */ LAYOUT_SLOT2_TARGET_I8,
  /* 151 CMP_LOOSE_EQUAL_LOCALS              */ LAYOUT_SLOT2_TARGET,
  /* 152 CMP_LOOSE_NOT_EQUAL_LOCALS_SHORT        */ LAYOUT_SLOT2_TARGET_I8,
  /* 153 CMP_LOOSE_NOT_EQUAL_LOCALS              */ LAYOUT_SLOT2_TARGET,
  /* 154 DIV_LOCALS                 */ LAYOUT_SLOT2,
  /* 155 MOD_LOCALS                 */ LAYOUT_SLOT2,
  /* 156 ADD_ACCUMULATE_LOCAL            */ LAYOUT_SLOT2,
  /* 157 SUB_ACCUMULATE_LOCAL            */ LAYOUT_SLOT2,
  /* 158 MUL_ACCUMULATE_LOCAL            */ LAYOUT_SLOT2,
  /* 159 DIV_ACCUMULATE_LOCAL            */ LAYOUT_SLOT2,
  /* 160 MOD_ACCUMULATE_LOCAL            */ LAYOUT_SLOT2,
  /* 161 ADD_CONST_ACCUMULATE_LOCAL      */ LAYOUT_SLOT2,
  /* 162 SUB_CONST_ACCUMULATE_LOCAL      */ LAYOUT_SLOT2,
  /* 163 MUL_CONST_ACCUMULATE_LOCAL      */ LAYOUT_SLOT2,
  /* 164 DIV_CONST_ACCUMULATE_LOCAL      */ LAYOUT_SLOT2,
  /* 165 MOD_CONST_ACCUMULATE_LOCAL      */ LAYOUT_SLOT2,
  /* 166 GET_PROPERTY_LOCAL_CONST       */ LAYOUT_SLOT2,
  /* 167 ADD_ACCUMULATE_LOCAL_INDEX      */ LAYOUT_SLOT3,
  /* 168 SUB_ACCUMULATE_LOCAL_INDEX      */ LAYOUT_SLOT3,
  /* 169 MUL_ACCUMULATE_LOCAL_INDEX      */ LAYOUT_SLOT3,
  /* 170 DIV_ACCUMULATE_LOCAL_INDEX      */ LAYOUT_SLOT3,
  /* 171 MOD_ACCUMULATE_LOCAL_INDEX      */ LAYOUT_SLOT3,
  /* 172 CMP_LESS_THAN_LOCAL_PROP_SHORT    */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 173 CMP_LESS_THAN_LOCAL_PROP          */ LAYOUT_SLOT2_CONST_TARGET,
  /* 174 CMP_GREATER_THAN_LOCAL_PROP_SHORT    */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 175 CMP_GREATER_THAN_LOCAL_PROP          */ LAYOUT_SLOT2_CONST_TARGET,
  /* 176 CMP_LESS_EQUAL_LOCAL_PROP_SHORT    */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 177 CMP_LESS_EQUAL_LOCAL_PROP          */ LAYOUT_SLOT2_CONST_TARGET,
  /* 178 CMP_GREATER_EQUAL_LOCAL_PROP_SHORT    */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 179 CMP_GREATER_EQUAL_LOCAL_PROP          */ LAYOUT_SLOT2_CONST_TARGET,
  /* 180 CMP_STRICT_EQUAL_LOCAL_PROP_SHORT   */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 181 CMP_STRICT_EQUAL_LOCAL_PROP         */ LAYOUT_SLOT2_CONST_TARGET,
  /* 182 CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT   */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 183 CMP_STRICT_NOT_EQUAL_LOCAL_PROP         */ LAYOUT_SLOT2_CONST_TARGET,
  /* 184 CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT    */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 185 CMP_LOOSE_EQUAL_LOCAL_PROP          */ LAYOUT_SLOT2_CONST_TARGET,
  /* 186 CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT    */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 187 CMP_LOOSE_NOT_EQUAL_LOCAL_PROP          */ LAYOUT_SLOT2_CONST_TARGET,
  /* 188 ITERATOR_OPEN              */ LAYOUT_NONE,
  /* 189 ITERATOR_NEXT              */ LAYOUT_SLOT2,
  /* 190 PAUSE                      */ LAYOUT_NONE,
  /* 191 INC_CMP_LESS_THAN_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 192 INC_CMP_LESS_THAN_LOCAL_PROP      */ LAYOUT_SLOT2_CONST_TARGET,
  /* 193 INC_CMP_LESS_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 194 INC_CMP_LESS_EQUAL_LOCAL_PROP      */ LAYOUT_SLOT2_CONST_TARGET,
  /* 195 INC_CMP_LESS_THAN_LOCALS_SHORT    */ LAYOUT_SLOT2_TARGET_I8,
  /* 196 INC_CMP_LESS_THAN_LOCALS          */ LAYOUT_SLOT2_TARGET,
  /* 197 INC_CMP_LESS_EQUAL_LOCALS_SHORT    */ LAYOUT_SLOT2_TARGET_I8,
  /* 198 INC_CMP_LESS_EQUAL_LOCALS          */ LAYOUT_SLOT2_TARGET,
];

/** 逻辑编号空间大小（最大编号 + 1，含空闲编号）。 */
export const OPCODE_COUNT = OPCODE_LAYOUT.length;

/** 取操作数形状；未知 / 空闲编号返回 {@link LAYOUT_INVALID}。 */
export function opcodeLayout(op: number): number {
  return OPCODE_LAYOUT[op] ?? LAYOUT_INVALID;
}

/** 判断给定字节是否为已知的逻辑 Opcode（空闲编号判否）。 */
export function isOpcode(op: number): boolean {
  const layout = OPCODE_LAYOUT[op];
  return layout !== undefined && layout !== LAYOUT_INVALID;
}

/**
 * 逻辑 Opcode 编码后的字节长度。
 *
 * `targetWidth` 决定跳转目标位宽（默认 4），`operandWidth` 决定其余操作数位宽
 * （默认 2）。未知编号返回 -1。
 */
export function instructionSize(
  op: number,
  targetWidth: number = 4,
  operandWidth: number = 2,
): number {
  return layoutSize(opcodeLayout(op), targetWidth, operandWidth);
}

/** 按操作数形状算编码长度；{@link LAYOUT_INVALID} 返回 -1。 */
export function layoutSize(
  layout: number,
  targetWidth: number,
  operandWidth: number,
): number {
  switch (layout) {
    case LAYOUT_NONE:
      return 1;
    case LAYOUT_CTOR:
      return 5;
    case LAYOUT_TARGET:
      return 1 + targetWidth;
    case LAYOUT_TARGET_I8:
      return 2;
    case LAYOUT_SLOT:
    case LAYOUT_CONST:
    case LAYOUT_NAME:
    case LAYOUT_ARGC:
      return 1 + operandWidth;
    case LAYOUT_SLOT2:
      return 1 + 2 * operandWidth;
    case LAYOUT_SLOT3:
      return 1 + 3 * operandWidth;
    case LAYOUT_SLOT2_TARGET:
      return 1 + 2 * operandWidth + targetWidth;
    case LAYOUT_SLOT2_TARGET_I8:
      return 2 + 2 * operandWidth;
    case LAYOUT_SLOT2_CONST_TARGET:
      return 1 + 3 * operandWidth + targetWidth;
    case LAYOUT_SLOT2_CONST_TARGET_I8:
      return 2 + 3 * operandWidth;
    default:
      return -1;
  }
}

/**
 * 跳转目标操作数相对**指令起点**的字节偏移；没有跳转操作数时返回 -1。
 *
 * 解码器、反汇编器、常量池重排三处都要按形状找目标 / 常量位置，统一从这里取，
 * 避免各自维护一份「哪种形状的目标在哪」的字符串比对。
 */
export function targetOffset(layout: number, operandWidth: number): number {
  switch (layout) {
    case LAYOUT_TARGET:
    case LAYOUT_TARGET_I8:
      return 1;
    case LAYOUT_SLOT2_TARGET:
    case LAYOUT_SLOT2_TARGET_I8:
      return 1 + 2 * operandWidth;
    case LAYOUT_SLOT2_CONST_TARGET:
    case LAYOUT_SLOT2_CONST_TARGET_I8:
      return 1 + 3 * operandWidth;
    default:
      return -1;
  }
}

/** 该形状的跳转目标是 i8 相对偏移（相对操作数结束位置）还是绝对值。 */
export function isShortTarget(layout: number): boolean {
  return (
    layout === LAYOUT_TARGET_I8 ||
    layout === LAYOUT_SLOT2_TARGET_I8 ||
    layout === LAYOUT_SLOT2_CONST_TARGET_I8
  );
}

/** 该形状在跳转目标之前有几个 u16 操作数（0–3）。 */
export function operandCount(layout: number): number {
  switch (layout) {
    case LAYOUT_SLOT:
    case LAYOUT_CONST:
    case LAYOUT_NAME:
    case LAYOUT_ARGC:
      return 1;
    case LAYOUT_SLOT2:
    case LAYOUT_SLOT2_TARGET:
    case LAYOUT_SLOT2_TARGET_I8:
      return 2;
    case LAYOUT_SLOT3:
    case LAYOUT_SLOT2_CONST_TARGET:
    case LAYOUT_SLOT2_CONST_TARGET_I8:
      return 3;
    default:
      return 0;
  }
}
