/**
 * 逻辑 Opcode 的**数值层**：编号、操作数形状、编码长度。
 *
 * 这一层被运行时直接引用（`decoder` / `opcode-map`），所以它**不含任何名字或
 * 语义字符串**：数组下标即逻辑编号，元素是 `LAYOUT_*` 数字。名字、特性归属、
 * 反汇编用的文字标签都在 `isa.ts`——那个模块只服务编译器与工具，不进运行时包。
 *
 * 为什么分成两层：整个 ISA 元数据（198 条 name/operand/owner 字符串）约 34 KB，
 * 原先因为 `decoder` 需要「这条指令多长、跳转目标在哪」而被整包拖进运行时。
 * 运行时真正需要的只有「长度 + 跳转形状」，用一张紧凑的布局表就够了。
 * 分层后 `scripts/check-runtime-strings.mjs` 会守住这条边界（运行时包里不允许
 * 出现任何 opcode 名字）。
 */

import type { OperandWidth, TargetWidth } from "./container.js";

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
/** 一个 u16 槽位 + 一个 u16 常量池下标（slot, const）。 */
export const LAYOUT_SLOT_CONST = 14;
/** 两个 u16 槽位 + 一个 u16 常量池下标（slot, slot, const）。 */
export const LAYOUT_SLOT2_CONST = 15;
/** 一个 u16 槽位 + 一个 u16 常量池下标 + 绝对跳转目标。 */
export const LAYOUT_SLOT_CONST_TARGET = 16;
/** 一个 u16 槽位 + 一个 u16 常量池下标 + i8 相对跳转。 */
export const LAYOUT_SLOT_CONST_TARGET_I8 = 17;
/** 一个 u16 槽位 + 绝对跳转目标。 */
export const LAYOUT_SLOT_TARGET = 18;
/** 三个 u16 槽位 + 一个 u16 常量池下标 + 绝对跳转目标。 */
export const LAYOUT_SLOT3_CONST_TARGET = 19;
/** 三个 u16 槽位 + 一个 u16 常量池下标 + i8 相对跳转。 */
export const LAYOUT_SLOT3_CONST_TARGET_I8 = 20;
/** 四个 u16 槽位 + 绝对跳转目标。 */
export const LAYOUT_SLOT4_TARGET = 21;
/** 四个 u16 槽位 + i8 相对跳转。 */
export const LAYOUT_SLOT4_TARGET_I8 = 22;
/** 四个 u16 槽位（无跳转）。 */
export const LAYOUT_SLOT4 = 23;
/** 三个 u16 槽位 + 一个 u16 常量池下标（slot, slot, slot, const）。 */
export const LAYOUT_SLOT3_CONST = 24;
/** 一个 u16 槽位 + i8 相对跳转。 */
export const LAYOUT_SLOT_TARGET_I8 = 25;
/** 一个 u16 常量池下标 + 绝对跳转目标。 */
export const LAYOUT_CONST_TARGET = 26;
/** 一个 u16 常量池下标 + i8 相对跳转。 */
export const LAYOUT_CONST_TARGET_I8 = 27;
/** 一个 u16 槽位 + 两个 u16 常量池下标（slot, const, const）。 */
export const LAYOUT_SLOT_CONST2 = 28;
/** 两个 u16 常量池下标（const, const）。 */
export const LAYOUT_CONST2 = 29;
/** 空闲编号（编号空间里未使用的槽，`isOpcode` 判否）。 */
export const LAYOUT_INVALID = 0xffff;

/**
 * 逻辑编号 → 操作数形状。下标即编号，所以数组长度就是编号空间大小。
 *
 * 每一行末尾的注释是给评审用的：改编号 / 改形状时能直接看出影响哪条指令。
 * 运行时不读这些注释，也不读名字——它只按下标取 `LAYOUT_*`。
 */
export const OPCODE_LAYOUT: readonly number[] = [
  /*   0 (removed: NOP)                 */ LAYOUT_INVALID,
  /*   1 PUSH_CONST                     */ LAYOUT_CONST,
  /*   2 PUSH_UNDEFINED                 */ LAYOUT_NONE,
  /*   3 DUP                            */ LAYOUT_NONE,
  /*   4 POP                            */ LAYOUT_NONE,
  /*   5 LOAD_LOCAL                     */ LAYOUT_SLOT,
  /*   6 STORE_LOCAL                    */ LAYOUT_SLOT,
  /*   7 COPY_LOCAL                     */ LAYOUT_SLOT2,
  /*   8 LOAD_LOCAL_PAIR                */ LAYOUT_SLOT2,
  /*   9 LOAD_LOCAL_OPTIONAL            */ LAYOUT_SLOT,
  /*  10 LOAD_UPVALUE                   */ LAYOUT_SLOT2,
  /*  11 STORE_UPVALUE                  */ LAYOUT_SLOT2,
  /*  12 MARK_CONSTANT_BINDING          */ LAYOUT_SLOT,
  /*  13 REFRESH_BINDING                */ LAYOUT_SLOT,
  /*  14 MARK_TEMPORAL_DEAD_ZONE        */ LAYOUT_SLOT,
  /*  15 INIT_BINDING                   */ LAYOUT_SLOT,
  /*  16 INIT_FUNCTION_NAME             */ LAYOUT_SLOT,
  /*  17 LOAD_GLOBAL                    */ LAYOUT_NAME,
  /*  18 TYPEOF_GLOBAL                  */ LAYOUT_NONE,
  /*  19 DECLARE_GLOBAL_VAR             */ LAYOUT_NAME,
  /*  20 SET_GLOBAL_VAR                 */ LAYOUT_NAME,
  /*  21 DECLARE_GLOBAL_LEXICAL         */ LAYOUT_SLOT2,
  /*  22 RESOLVE_GLOBAL                 */ LAYOUT_NAME,
  /*  23 SET_GLOBAL_REFERENCE           */ LAYOUT_NAME,
  /*  24 GET_PROPERTY                   */ LAYOUT_NONE,
  /*  25 SET_PROPERTY                   */ LAYOUT_NONE,
  /*  26 IN                             */ LAYOUT_NONE,
  /*  27 DELETE                         */ LAYOUT_NONE,
  /*  28 GET_PROTOTYPE                  */ LAYOUT_NONE,
  /*  29 TO_PROPERTY_KEY                */ LAYOUT_NONE,
  /*  30 DEFINE_FIELD                   */ LAYOUT_NONE,
  /*  31 GET_PROPERTY_CONST             */ LAYOUT_CONST,
  /*  32 FOR_IN_KEYS                    */ LAYOUT_NONE,
  /*  33 SET_PROTOTYPE_LITERAL          */ LAYOUT_NONE,
  /*  34 DEFINE_DATA_PROPERTY           */ LAYOUT_NONE,
  /*  35 ARRAY_PUSH                     */ LAYOUT_NONE,
  /*  36 COPY_DATA_PROPERTIES_EXCLUDED  */ LAYOUT_ARGC,
  /*  37 ADD                            */ LAYOUT_NONE,
  /*  38 SUB                            */ LAYOUT_NONE,
  /*  39 MUL                            */ LAYOUT_NONE,
  /*  40 DIV                            */ LAYOUT_NONE,
  /*  41 NOT                            */ LAYOUT_NONE,
  /*  42 NEGATE                         */ LAYOUT_NONE,
  /*  43 MOD                            */ LAYOUT_NONE,
  /*  44 TYPEOF                         */ LAYOUT_NONE,
  /*  45 VOID                           */ LAYOUT_NONE,
  /*  46 ADD_CONST                      */ LAYOUT_CONST,
  /*  47 SUB_CONST                      */ LAYOUT_CONST,
  /*  48 MUL_CONST                      */ LAYOUT_CONST,
  /*  49 DIV_CONST                      */ LAYOUT_CONST,
  /*  50 MOD_CONST                      */ LAYOUT_CONST,
  /*  51 BITWISE_AND                    */ LAYOUT_NONE,
  /*  52 BITWISE_OR                     */ LAYOUT_NONE,
  /*  53 BITWISE_XOR                    */ LAYOUT_NONE,
  /*  54 SHIFT_LEFT                     */ LAYOUT_NONE,
  /*  55 SHIFT_RIGHT                    */ LAYOUT_NONE,
  /*  56 SHIFT_RIGHT_UNSIGNED           */ LAYOUT_NONE,
  /*  57 BITWISE_NOT                    */ LAYOUT_NONE,
  /*  58 INSTANCEOF                     */ LAYOUT_NONE,
  /*  59 EXP                            */ LAYOUT_NONE,
  /*  60 TO_NUMBER                      */ LAYOUT_NONE,
  /*  61 TO_NUMERIC                     */ LAYOUT_NONE,
  /*  62 INCREMENT_NUMERIC              */ LAYOUT_NONE,
  /*  63 DECREMENT_NUMERIC              */ LAYOUT_NONE,
  /*  64 EQUAL_STRICT                   */ LAYOUT_NONE,
  /*  65 LESS_THAN                      */ LAYOUT_NONE,
  /*  66 JUMP                           */ LAYOUT_TARGET,
  /*  67 JUMP_IF_FALSE                  */ LAYOUT_TARGET,
  /*  68 NOT_EQUAL_STRICT               */ LAYOUT_NONE,
  /*  69 EQUAL_LOOSE                    */ LAYOUT_NONE,
  /*  70 NOT_EQUAL_LOOSE                */ LAYOUT_NONE,
  /*  71 GREATER_THAN                   */ LAYOUT_NONE,
  /*  72 LESS_EQUAL                     */ LAYOUT_NONE,
  /*  73 GREATER_EQUAL                  */ LAYOUT_NONE,
  /*  74 JUMP_SHORT                     */ LAYOUT_TARGET_I8,
  /*  75 JUMP_IF_FALSE_SHORT            */ LAYOUT_TARGET_I8,
  /*  76 CALL                           */ LAYOUT_ARGC,
  /*  77 RETURN                         */ LAYOUT_NONE,
  /*  78 THROW                          */ LAYOUT_NONE,
  /*  79 HALT                           */ LAYOUT_NONE,
  /*  80 PAUSE                          */ LAYOUT_NONE,
  /*  81 NEW_OBJECT                     */ LAYOUT_NONE,
  /*  82 NEW_ARRAY                      */ LAYOUT_ARGC,
  /*  83 MAKE_CLOSURE                   */ LAYOUT_ARGC,
  /*  84 REST                           */ LAYOUT_ARGC,
  /*  85 LOAD_TEMPLATE_CACHE            */ LAYOUT_CONST,
  /*  86 STORE_TEMPLATE_CACHE           */ LAYOUT_CONST,
  /*  87 MAKE_TEMPLATE_OBJECT           */ LAYOUT_NONE,
  /*  88 MAKE_ARRAY                     */ LAYOUT_ARGC,
  /*  89 MAKE_OBJECT                    */ LAYOUT_ARGC,
  /*  90 SET_FUNCTION_NAME              */ LAYOUT_CONST,
  /*  91 LOAD_THIS                      */ LAYOUT_NONE,
  /*  92 LOAD_ARGUMENTS                 */ LAYOUT_NONE,
  /*  93 LOAD_HOME_OBJECT               */ LAYOUT_NONE,
  /*  94 MAKE_METHOD                    */ LAYOUT_ARGC,
  /*  95 LOAD_NEW_TARGET                */ LAYOUT_NONE,
  /*  96 SUPER_CALL                     */ LAYOUT_SLOT,
  /*  97 LOAD_IMPORT_META               */ LAYOUT_NONE,
  /*  98 DYNAMIC_IMPORT                 */ LAYOUT_SLOT,
  /*  99 SUPER_GET                      */ LAYOUT_NONE,
  /* 100 MAKE_ACCESSOR                  */ LAYOUT_SLOT,
  /* 101 LOAD_DYNAMIC_HOME_OBJECT       */ LAYOUT_NONE,
  /* 102 SUPER_SET                      */ LAYOUT_NONE,
  /* 103 SUPER_CHECK_THIS               */ LAYOUT_NONE,
  /* 104 MAKE_CLASS                     */ LAYOUT_CTOR,
  /* 105 CONSTRUCT                      */ LAYOUT_ARGC,
  /* 106 MAKE_DERIVED_CLASS             */ LAYOUT_CTOR,
  /* 107 GET_PRIVATE                    */ LAYOUT_SLOT2,
  /* 108 SET_PRIVATE                    */ LAYOUT_SLOT2,
  /* 109 GET_PRIVATE_STATIC             */ LAYOUT_SLOT,
  /* 110 SET_PRIVATE_STATIC             */ LAYOUT_SLOT,
  /* 111 SET_CONSTRUCT_RESULT           */ LAYOUT_NONE,
  /* 112 CONSTRUCT_SPREAD               */ LAYOUT_NONE,
  /* 113 INIT_PRIVATE                   */ LAYOUT_SLOT2,
  /* 114 SET_HANDLE_BRAND               */ LAYOUT_NONE,
  /* 115 INIT_BRAND                     */ LAYOUT_NONE,
  /* 116 BRAND_CHECK                    */ LAYOUT_ARGC,
  /* 117 HAS_PRIVATE                    */ LAYOUT_SLOT2,
  /* 118 CHECK_CONSTRUCTOR              */ LAYOUT_NONE,
  /* 119 INIT_PRIVATE_STATIC            */ LAYOUT_SLOT,
  /* 120 GET_ITERATOR                   */ LAYOUT_NONE,
  /* 121 ITERATOR_STEP                  */ LAYOUT_NONE,
  /* 122 ITERATOR_CLOSE                 */ LAYOUT_NONE,
  /* 123 ITERATOR_CLOSE_THROW           */ LAYOUT_NONE,
  /* 124 ASYNC_FROM_SYNC                */ LAYOUT_NONE,
  /* 125 ITERATOR_OPEN                  */ LAYOUT_NONE,
  /* 126 (removed: ITERATOR_NEXT)      */ LAYOUT_INVALID,
  /* 127 AWAIT                          */ LAYOUT_NONE,
  /* 128 YIELD                          */ LAYOUT_NONE,
  /* 129 YIELD_DELEGATE                 */ LAYOUT_NONE,
  /* 130 USING                          */ LAYOUT_SLOT,
  /* 131 DISPOSE                        */ LAYOUT_SLOT,
  /* 132 CHECK_DISPOSE_ERROR            */ LAYOUT_NONE,
  /* 133 ADD_LOCALS                     */ LAYOUT_SLOT2,
  /* 134 SUB_LOCALS                     */ LAYOUT_SLOT2,
  /* 135 MUL_LOCALS                     */ LAYOUT_SLOT2,
  /* 136 PREPARE_REFERENCE_KEY          */ LAYOUT_NONE,
  /* 137 INCREMENT_LOCAL                */ LAYOUT_SLOT,
  /* 138 DECREMENT_LOCAL                */ LAYOUT_SLOT,
  /* 139 CMP_LESS_THAN_LOCALS_SHORT     */ LAYOUT_SLOT2_TARGET_I8,
  /* 140 CMP_LESS_THAN_LOCALS           */ LAYOUT_SLOT2_TARGET,
  /* 141 CMP_GREATER_THAN_LOCALS_SHORT  */ LAYOUT_SLOT2_TARGET_I8,
  /* 142 CMP_GREATER_THAN_LOCALS        */ LAYOUT_SLOT2_TARGET,
  /* 143 CMP_LESS_EQUAL_LOCALS_SHORT    */ LAYOUT_SLOT2_TARGET_I8,
  /* 144 CMP_LESS_EQUAL_LOCALS          */ LAYOUT_SLOT2_TARGET,
  /* 145 CMP_GREATER_EQUAL_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 146 CMP_GREATER_EQUAL_LOCALS       */ LAYOUT_SLOT2_TARGET,
  /* 147 CMP_STRICT_EQUAL_LOCALS_SHORT  */ LAYOUT_SLOT2_TARGET_I8,
  /* 148 CMP_STRICT_EQUAL_LOCALS        */ LAYOUT_SLOT2_TARGET,
  /* 149 CMP_STRICT_NOT_EQUAL_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 150 CMP_STRICT_NOT_EQUAL_LOCALS    */ LAYOUT_SLOT2_TARGET,
  /* 151 CMP_LOOSE_EQUAL_LOCALS_SHORT   */ LAYOUT_SLOT2_TARGET_I8,
  /* 152 CMP_LOOSE_EQUAL_LOCALS         */ LAYOUT_SLOT2_TARGET,
  /* 153 CMP_LOOSE_NOT_EQUAL_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 154 CMP_LOOSE_NOT_EQUAL_LOCALS     */ LAYOUT_SLOT2_TARGET,
  /* 155 DIV_LOCALS                     */ LAYOUT_SLOT2,
  /* 156 MOD_LOCALS                     */ LAYOUT_SLOT2,
  /* 157 (removed: ADD_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 158 (removed: SUB_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 159 (removed: MUL_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 160 (removed: DIV_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 161 (removed: MOD_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 162 (removed: ADD_CONST_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 163 (removed: SUB_CONST_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 164 (removed: MUL_CONST_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 165 (removed: DIV_CONST_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 166 (removed: MOD_CONST_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 167 GET_PROPERTY_LOCAL_CONST       */ LAYOUT_SLOT2,
  /* 168 ADD_ACCUMULATE_LOCAL_INDEX     */ LAYOUT_SLOT3,
  /* 169 SUB_ACCUMULATE_LOCAL_INDEX     */ LAYOUT_SLOT3,
  /* 170 MUL_ACCUMULATE_LOCAL_INDEX     */ LAYOUT_SLOT3,
  /* 171 DIV_ACCUMULATE_LOCAL_INDEX     */ LAYOUT_SLOT3,
  /* 172 MOD_ACCUMULATE_LOCAL_INDEX     */ LAYOUT_SLOT3,
  /* 173 CMP_LESS_THAN_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 174 CMP_LESS_THAN_LOCAL_PROP       */ LAYOUT_SLOT2_CONST_TARGET,
  /* 175 CMP_GREATER_THAN_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 176 CMP_GREATER_THAN_LOCAL_PROP    */ LAYOUT_SLOT2_CONST_TARGET,
  /* 177 CMP_LESS_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 178 CMP_LESS_EQUAL_LOCAL_PROP      */ LAYOUT_SLOT2_CONST_TARGET,
  /* 179 CMP_GREATER_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 180 CMP_GREATER_EQUAL_LOCAL_PROP   */ LAYOUT_SLOT2_CONST_TARGET,
  /* 181 CMP_STRICT_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 182 CMP_STRICT_EQUAL_LOCAL_PROP    */ LAYOUT_SLOT2_CONST_TARGET,
  /* 183 CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 184 CMP_STRICT_NOT_EQUAL_LOCAL_PROP */ LAYOUT_SLOT2_CONST_TARGET,
  /* 185 CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 186 CMP_LOOSE_EQUAL_LOCAL_PROP     */ LAYOUT_SLOT2_CONST_TARGET,
  /* 187 CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 188 CMP_LOOSE_NOT_EQUAL_LOCAL_PROP */ LAYOUT_SLOT2_CONST_TARGET,
  /* 189 INC_CMP_LESS_THAN_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 190 INC_CMP_LESS_THAN_LOCAL_PROP   */ LAYOUT_SLOT2_CONST_TARGET,
  /* 191 INC_CMP_LESS_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 192 INC_CMP_LESS_EQUAL_LOCAL_PROP  */ LAYOUT_SLOT2_CONST_TARGET,
  /* 193 INC_CMP_LESS_THAN_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 194 INC_CMP_LESS_THAN_LOCALS       */ LAYOUT_SLOT2_TARGET,
  /* 195 INC_CMP_LESS_EQUAL_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 196 INC_CMP_LESS_EQUAL_LOCALS      */ LAYOUT_SLOT2_TARGET,
  /* 197 ADD_ACCUMULATE_MUL_LOCAL       */ LAYOUT_SLOT3,
  /* 198 DELETE_GLOBAL                  */ LAYOUT_NAME,
  /* 199 ADD_ACCUMULATE_UPVALUE_LOCAL   */ LAYOUT_SLOT3,
  /* 200 ADD_ACCUMULATE_UPVALUE_UPVALUE */ LAYOUT_SLOT3,
  /* 201 BIT_AND_ACCUMULATE_LOCAL       */ LAYOUT_SLOT2,
  /* 202 BIT_OR_ACCUMULATE_LOCAL        */ LAYOUT_SLOT2,
  /* 203 BIT_XOR_ACCUMULATE_LOCAL       */ LAYOUT_SLOT2,
  /* 204 SHIFT_LEFT_ACCUMULATE_LOCAL    */ LAYOUT_SLOT2,
  /* 205 SHIFT_RIGHT_ACCUMULATE_LOCAL   */ LAYOUT_SLOT2,
  /* 206 SHIFT_RIGHT_UNSIGNED_ACCUM_LOCAL */ LAYOUT_SLOT2,
  /* 207 BIT_AND_CONST_ACCUM_LOCAL     */ LAYOUT_SLOT2,
  /* 208 BIT_OR_CONST_ACCUM_LOCAL      */ LAYOUT_SLOT2,
  /* 209 BIT_XOR_CONST_ACCUM_LOCAL     */ LAYOUT_SLOT2,
  /* 210 SHIFT_LEFT_CONST_ACCUM_LOCAL  */ LAYOUT_SLOT2,
  /* 211 SHIFT_RIGHT_CONST_ACCUM_LOCAL */ LAYOUT_SLOT2,
  /* 212 SHIFT_RIGHT_UNSIGNED_CONST_ACCUM_LOCAL */ LAYOUT_SLOT2,
  /* 213 (removed: GET_PROP_ACCUMULATE_CONST) */ LAYOUT_INVALID,
  /* 214 (removed: GET_PROP_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 215 (removed: SUB_PROP_ACCUMULATE_CONST) */ LAYOUT_INVALID,
  /* 216 (removed: SUB_PROP_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 217 (removed: MUL_PROP_ACCUMULATE_CONST) */ LAYOUT_INVALID,
  /* 218 (removed: MUL_PROP_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 219 (removed: DIV_PROP_ACCUMULATE_CONST) */ LAYOUT_INVALID,
  /* 220 (removed: DIV_PROP_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 221 (removed: MOD_PROP_ACCUMULATE_CONST) */ LAYOUT_INVALID,
  /* 222 (removed: MOD_PROP_ACCUMULATE_LOCAL) */ LAYOUT_INVALID,
  /* 223 GET_PROPERTY_LOCAL_DYNAMIC  */ LAYOUT_SLOT2,
  /* 224 INC_CMP_GREATER_THAN_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 225 INC_CMP_GREATER_THAN_LOCALS       */ LAYOUT_SLOT2_TARGET,
  /* 226 INC_CMP_GREATER_EQUAL_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 227 INC_CMP_GREATER_EQUAL_LOCALS       */ LAYOUT_SLOT2_TARGET,
  /* 228 INC_CMP_STRICT_EQUAL_LOCALS_SHORT  */ LAYOUT_SLOT2_TARGET_I8,
  /* 229 INC_CMP_STRICT_EQUAL_LOCALS        */ LAYOUT_SLOT2_TARGET,
  /* 230 INC_CMP_STRICT_NOT_EQUAL_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 231 INC_CMP_STRICT_NOT_EQUAL_LOCALS    */ LAYOUT_SLOT2_TARGET,
  /* 232 INC_CMP_LOOSE_EQUAL_LOCALS_SHORT   */ LAYOUT_SLOT2_TARGET_I8,
  /* 233 INC_CMP_LOOSE_EQUAL_LOCALS         */ LAYOUT_SLOT2_TARGET,
  /* 234 INC_CMP_LOOSE_NOT_EQUAL_LOCALS_SHORT */ LAYOUT_SLOT2_TARGET_I8,
  /* 235 INC_CMP_LOOSE_NOT_EQUAL_LOCALS     */ LAYOUT_SLOT2_TARGET,
  /* 236 INC_CMP_GREATER_THAN_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 237 INC_CMP_GREATER_THAN_LOCAL_PROP       */ LAYOUT_SLOT2_CONST_TARGET,
  /* 238 INC_CMP_GREATER_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 239 INC_CMP_GREATER_EQUAL_LOCAL_PROP      */ LAYOUT_SLOT2_CONST_TARGET,
  /* 240 INC_CMP_STRICT_EQUAL_LOCAL_PROP_SHORT  */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 241 INC_CMP_STRICT_EQUAL_LOCAL_PROP        */ LAYOUT_SLOT2_CONST_TARGET,
  /* 242 INC_CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 243 INC_CMP_STRICT_NOT_EQUAL_LOCAL_PROP    */ LAYOUT_SLOT2_CONST_TARGET,
  /* 244 INC_CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT   */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 245 INC_CMP_LOOSE_EQUAL_LOCAL_PROP         */ LAYOUT_SLOT2_CONST_TARGET,
  /* 246 INC_CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 247 INC_CMP_LOOSE_NOT_EQUAL_LOCAL_PROP     */ LAYOUT_SLOT2_CONST_TARGET,
  /* 248 SUB_ACCUMULATE_UPVALUE_LOCAL           */ LAYOUT_SLOT3,
  /* 249 MUL_ACCUMULATE_UPVALUE_LOCAL           */ LAYOUT_SLOT3,
  /* 250 DIV_ACCUMULATE_UPVALUE_LOCAL           */ LAYOUT_SLOT3,
  /* 251 MOD_ACCUMULATE_UPVALUE_LOCAL           */ LAYOUT_SLOT3,
  /* 252 SUB_ACCUMULATE_UPVALUE_UPVALUE         */ LAYOUT_SLOT3,
  /* 253 MUL_ACCUMULATE_UPVALUE_UPVALUE         */ LAYOUT_SLOT3,
  /* 254 DIV_ACCUMULATE_UPVALUE_UPVALUE         */ LAYOUT_SLOT3,
  /* 255 MOD_ACCUMULATE_UPVALUE_UPVALUE         */ LAYOUT_SLOT3,
  /* 256 (removed: STORE_CONST_LOCAL)           */ LAYOUT_INVALID,
  /* 257 GET_PROPERTY_CONST_LOCAL               */ LAYOUT_SLOT_CONST,
  /* 258 GET_PROPERTY_LOCAL_CONST_STORE         */ LAYOUT_SLOT2_CONST,
  /* 259 CMP_LESS_THAN_LOCAL_CONST_SHORT        */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 260 CMP_LESS_THAN_LOCAL_CONST              */ LAYOUT_SLOT_CONST_TARGET,
  /* 261 CMP_LESS_EQUAL_LOCAL_CONST_SHORT       */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 262 CMP_LESS_EQUAL_LOCAL_CONST             */ LAYOUT_SLOT_CONST_TARGET,
  /* 263 (removed: LOAD_CONST_TO_ACC)         */ LAYOUT_INVALID,
  /* 264 (removed: LOAD_LOCAL_TO_ACC)         */ LAYOUT_INVALID,
  /* 265 (removed: STORE_ACC_TO_LOCAL)        */ LAYOUT_INVALID,
  /* 266 (removed: ADD_TO_ACC_CONST)          */ LAYOUT_INVALID,
  /* 267 (removed: ADD_TO_ACC_LOCAL)          */ LAYOUT_INVALID,
  /* 268 (removed: SUB_TO_ACC_CONST)          */ LAYOUT_INVALID,
  /* 269 (removed: SUB_TO_ACC_LOCAL)          */ LAYOUT_INVALID,
  /* 270 (removed: MUL_TO_ACC_CONST)          */ LAYOUT_INVALID,
  /* 271 (removed: MUL_TO_ACC_LOCAL)          */ LAYOUT_INVALID,
  /* 272 (removed: DIV_TO_ACC_CONST)          */ LAYOUT_INVALID,
  /* 273 (removed: DIV_TO_ACC_LOCAL)          */ LAYOUT_INVALID,
  /* 274 (removed: MOD_TO_ACC_CONST)          */ LAYOUT_INVALID,
  /* 275 (removed: MOD_TO_ACC_LOCAL)          */ LAYOUT_INVALID,
  /* 276 (removed: PUSH_ACC)                  */ LAYOUT_INVALID,
  /* 277 (removed: POP_TO_ACC)                */ LAYOUT_INVALID,
  /* 278 (removed: RETURN_ACC)                */ LAYOUT_INVALID,
  // ── 超级指令（Super-instructions / Macro-opcodes） ──
  // 将高频指令序列合并为单条指令，减少 switch 分发开销。
  // 布局均为 SLOT2 或 SLOT_CONST，与现有指令编码长度一致，不增加体积。
  /* 279 LOAD_CONST_TO_ACC_AND_STORE            */ LAYOUT_SLOT_CONST,
  /* 280 ADD_LOCAL_TO_ACC_AND_STORE             */ LAYOUT_SLOT2,
  /* 281 SUB_LOCAL_TO_ACC_AND_STORE             */ LAYOUT_SLOT2,
  /* 282 MUL_LOCAL_TO_ACC_AND_STORE             */ LAYOUT_SLOT2,
  /* 283 DIV_LOCAL_TO_ACC_AND_STORE             */ LAYOUT_SLOT2,
  /* 284 MOD_LOCAL_TO_ACC_AND_STORE             */ LAYOUT_SLOT2,
  /* 285 ADD_CONST_TO_ACC_AND_STORE             */ LAYOUT_SLOT_CONST,
  /* 286 SUB_CONST_TO_ACC_AND_STORE             */ LAYOUT_SLOT_CONST,
  /* 287 MUL_CONST_TO_ACC_AND_STORE             */ LAYOUT_SLOT_CONST,
  /* 288 DIV_CONST_TO_ACC_AND_STORE             */ LAYOUT_SLOT_CONST,
  /* 289 MOD_CONST_TO_ACC_AND_STORE             */ LAYOUT_SLOT_CONST,
  // ── 返回与局部+常量超级指令 ──
  /* 290 RETURN_CONST                           */ LAYOUT_CONST,
  /* 291 RETURN_LOCAL                           */ LAYOUT_SLOT,
  /* 292 LOAD_LOCAL_ADD_CONST                   */ LAYOUT_SLOT_CONST,
  /* 293 LOAD_LOCAL_SUB_CONST                   */ LAYOUT_SLOT_CONST,
  /* 294 LOAD_LOCAL_MUL_CONST                   */ LAYOUT_SLOT_CONST,
  /* 295 LOAD_LOCAL_DIV_CONST                   */ LAYOUT_SLOT_CONST,
  /* 296 LOAD_LOCAL_MOD_CONST                   */ LAYOUT_SLOT_CONST,
  /* 297 COPY_LOCAL_TO_ACC_AND_STORE            */ LAYOUT_SLOT2,
  /* 298 SET_FUNCTION_NAME_KEY                 */ LAYOUT_SLOT2,
  /* 299 COPY_DATA_PROPERTIES_TO               */ LAYOUT_NONE,
  /* 300 (removed: SPREAD_NEXT)                */ LAYOUT_INVALID,
  /* 301 NEW_BARE_ARRAY                       */ LAYOUT_NONE,
  /* 302 FINALIZE_ARRAY                       */ LAYOUT_NONE,
  /* 303 INIT_CONST_BINDING                   */ LAYOUT_SLOT_CONST,
  /* 304 INIT_LOCAL_BINDING                   */ LAYOUT_SLOT2,
  /* 305 INIT_UNDEFINED_BINDING               */ LAYOUT_SLOT,
  /* 306 NULLISH_SELECT                       */ LAYOUT_NONE,
  /* 307 BITWISE_AND_CONST                    */ LAYOUT_CONST,
  /* 308 BITWISE_OR_CONST                     */ LAYOUT_CONST,
  /* 309 BITWISE_XOR_CONST                    */ LAYOUT_CONST,
  /* 310 SHIFT_LEFT_CONST                     */ LAYOUT_CONST,
  /* 311 SHIFT_RIGHT_CONST                    */ LAYOUT_CONST,
  /* 312 SHIFT_RIGHT_UNSIGNED_CONST           */ LAYOUT_CONST,
  /* 313 MAKE_NAMED_METHOD                    */ LAYOUT_SLOT3,
  /* 314 SPREAD_TO_ARRAY                      */ LAYOUT_NONE,
  /* 315 SPREAD_APPEND                        */ LAYOUT_NONE,
  /* 316 MAKE_OBJECT_METHOD                  */ LAYOUT_SLOT,
  // ── 无保护变体（仅供 constFree + tdzFree 函数的编译期改写使用） ──
  // 语义与对应的受保护指令相同，只是省去 Cell 的 initialized / constant /
  // fnNameBinding 检查。编译期通过函数 flags 静态证明后由 BytecodeBuilder
  // 在原位替换，操作数形状必须与对应指令一致，长度不变。
  /* 317 PLAIN_LOAD_LOCAL                    */ LAYOUT_SLOT,
  /* 318 PLAIN_STORE_LOCAL                   */ LAYOUT_SLOT,
  /* 319 PLAIN_COPY_LOCAL                    */ LAYOUT_SLOT2,
  /* 320 PLAIN_LOAD_LOCAL_PAIR               */ LAYOUT_SLOT2,
  /* 321 PLAIN_GET_PROPERTY_LOCAL_CONST      */ LAYOUT_SLOT2,
  /* 322 PLAIN_GET_PROPERTY_CONST_LOCAL      */ LAYOUT_SLOT2,
  /* 323 PLAIN_GET_PROPERTY_LOCAL_CONST_STORE*/ LAYOUT_SLOT2_CONST,
  /* 324 PLAIN_LOAD_CONST_TO_ACC_AND_STORE   */ LAYOUT_SLOT_CONST,
  /* 325 PLAIN_INIT_LOCAL_BINDING            */ LAYOUT_SLOT2,
  /* 326 PLAIN_CMP_LESS_THAN_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 327 PLAIN_CMP_LESS_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 328 CMP_GREATER_THAN_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 329 CMP_GREATER_THAN_LOCAL_CONST */ LAYOUT_SLOT_CONST_TARGET,
  /* 330 CMP_GREATER_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 331 CMP_GREATER_EQUAL_LOCAL_CONST */ LAYOUT_SLOT_CONST_TARGET,
  /* 332 PLAIN_CMP_GREATER_THAN_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 333 PLAIN_CMP_GREATER_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 334 BITWISE_CHAIN */ LAYOUT_CONST,
  /* 335 DEFINE_CLASS_METHOD */ LAYOUT_NONE,
  /* 336 DEFINE_CLASS_GETTER */ LAYOUT_NONE,
  /* 337 DEFINE_CLASS_SETTER */ LAYOUT_NONE,
  /* 338 DEFINE_CLASS_CONSTRUCTOR */ LAYOUT_NONE,
  /* 339 MAKE_CLASS_NO_BRAND */ LAYOUT_CTOR,
  /* 340 MAKE_DERIVED_CLASS_NO_BRAND */ LAYOUT_CTOR,
  /* 341 (removed: ITERATOR_NEXT_UNCHECKED) */ LAYOUT_INVALID,
  /* 342 ITERATOR_IS_FAST */ LAYOUT_SLOT,
  /* 343 (removed: ITERATOR_NEXT_FAST)        */ LAYOUT_INVALID,
  /* 344 (removed: ITERATOR_NEXT_SLOW)        */ LAYOUT_INVALID,
  /* 345 PLAIN_INCREMENT_LOCAL */ LAYOUT_SLOT,
  /* 346 PLAIN_DECREMENT_LOCAL */ LAYOUT_SLOT,
  /* 347 SPREAD_ARRAY_LITERAL */ LAYOUT_ARGC,
  /* 348 SWITCH_INT_TABLE */ LAYOUT_CONST,
  /* 349 LOAD_ENTRY_FUNC */ LAYOUT_NONE,
  /* 350 RESOLVE_ARRAY_SPREAD */ LAYOUT_ARGC,
  /* 351 LOAD_WELL_KNOWN_SYMBOL */ LAYOUT_NAME,
  /* 352 IS_INTRINSIC_SYMBOL_DISPOSE */ LAYOUT_NONE,
  /* 353 CACHE_BIGINT_CALL */ LAYOUT_SLOT2,
  /* 354 CALL_SELF */ LAYOUT_ARGC,
  // ── for-of 迭代步 + 分支融合（取代 ITERATOR_NEXT / _UNCHECKED / _FAST / _SLOW） ──
  // 语义 = 原迭代步压入 value 并按 done 结果跳转：迭代未结束时跳到目标（循环体），
  // 结束时落空继续执行（done 路径）。目标为模块绝对偏移。
  /* 355 ITERATOR_NEXT_BRANCH */ LAYOUT_SLOT2_TARGET,
  /* 356 ITERATOR_NEXT_UNCHECKED_BRANCH */ LAYOUT_SLOT2_TARGET,
  /* 357 ITERATOR_NEXT_FAST_BRANCH */ LAYOUT_SLOT_TARGET,
  /* 358 ITERATOR_NEXT_SLOW_BRANCH */ LAYOUT_SLOT2_TARGET,
  // ── 数组 for-of 下标访问专用超级指令 ──
  // 守卫一次判定 + 每轮迭代步融合，避免连续 emit 十条基础指令的 dispatch。
  /* 359 CHECK_ARRAY_ITERABLE */ LAYOUT_SLOT,
  /* 360 ARRAY_INDEX_STEP_BRANCH */ LAYOUT_SLOT2_TARGET,
  /* 361 ADD_ACCUMULATE_MUL_CONST_LOCAL */ LAYOUT_SLOT2_CONST,
  /* 362 CALL_SELF_LOCAL_SUB_CONST */ LAYOUT_SLOT_CONST,
  // 槽位-常量相等比较 + 条件跳转（含平坦帧无保护短跳变体）。
  /* 363 CMP_STRICT_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 364 CMP_STRICT_EQUAL_LOCAL_CONST */ LAYOUT_SLOT_CONST_TARGET,
  /* 365 CMP_STRICT_NOT_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 366 CMP_STRICT_NOT_EQUAL_LOCAL_CONST */ LAYOUT_SLOT_CONST_TARGET,
  /* 367 CMP_LOOSE_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 368 CMP_LOOSE_EQUAL_LOCAL_CONST */ LAYOUT_SLOT_CONST_TARGET,
  /* 369 CMP_LOOSE_NOT_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 370 CMP_LOOSE_NOT_EQUAL_LOCAL_CONST */ LAYOUT_SLOT_CONST_TARGET,
  /* 371 PLAIN_CMP_STRICT_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 372 PLAIN_CMP_STRICT_NOT_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 373 PLAIN_CMP_LOOSE_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  /* 374 PLAIN_CMP_LOOSE_NOT_EQUAL_LOCAL_CONST_SHORT */ LAYOUT_SLOT_CONST_TARGET_I8,
  // 循环步超级指令：累加、索引自增、属性比较与为真回跳合并为一条。
  /* 375 ACCUM_INDEX_LOOP_STEP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 376 ACCUM_INDEX_LOOP_STEP */ LAYOUT_SLOT3_CONST_TARGET,
  // ── for-in 步进、数组解构单步与索引属性比较融合 ──
  /* 377 FOR_IN_STEP_SHORT */ LAYOUT_SLOT4_TARGET_I8,
  /* 378 FOR_IN_STEP */ LAYOUT_SLOT4_TARGET,
  /* 379 ITERATOR_STEP_VALUE */ LAYOUT_SLOT2,
  /* 380 CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 381 CMP_LESS_THAN_LOCAL_INDEX_PROP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 382 CMP_LESS_EQUAL_LOCAL_INDEX_PROP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 383 CMP_LESS_EQUAL_LOCAL_INDEX_PROP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 384 CMP_LESS_THAN_INDEX_PROP_CONST_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 385 CMP_LESS_THAN_INDEX_PROP_CONST */ LAYOUT_SLOT3_CONST_TARGET,
  /* 386 CMP_STRICT_EQUAL_INDEX_PROP_LOCAL_SHORT */ LAYOUT_SLOT4_TARGET_I8,
  /* 387 CMP_STRICT_EQUAL_INDEX_PROP_LOCAL */ LAYOUT_SLOT4_TARGET,
  /* 388 TYPEOF_PROPERTY_STRICT_EQUAL_CONST_SHORT */ LAYOUT_SLOT2_CONST_TARGET_I8,
  /* 389 TYPEOF_PROPERTY_STRICT_EQUAL_CONST */ LAYOUT_SLOT2_CONST_TARGET,
  /* 390 ITERATOR_INIT */ LAYOUT_SLOT2,
  /* 391 ITERATOR_CLOSE_IF_NOT_DONE */ LAYOUT_SLOT2,
  /* 392 ITERATOR_STEP_BINDING */ LAYOUT_SLOT3,
  /* 393 INC_CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT */
  LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 394 INC_CMP_LESS_THAN_LOCAL_INDEX_PROP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 395 INC_CMP_LESS_EQUAL_LOCAL_INDEX_PROP_SHORT */
  LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 396 INC_CMP_LESS_EQUAL_LOCAL_INDEX_PROP */ LAYOUT_SLOT3_CONST_TARGET,
  // 本地循环步超级指令：累加、索引自增、与边界槽比较并回跳合并为一条。
  // 操作数 [accTarget][first][index][bound] + target。
  /* 397 ACCUM_LOCAL_LOOP_STEP_SHORT */ LAYOUT_SLOT4_TARGET_I8,
  /* 398 ACCUM_LOCAL_LOOP_STEP */ LAYOUT_SLOT4_TARGET,
  /* 399 ACCUM_MUL_LOCAL_LOOP_STEP_SHORT */ LAYOUT_SLOT4_TARGET_I8,
  /* 400 ACCUM_MUL_LOCAL_LOOP_STEP */ LAYOUT_SLOT4_TARGET,
  // 常量上界本地循环步与平坦帧无保护累加变体。
  /* 401 ACCUM_LOCAL_CONST_LOOP_STEP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 402 ACCUM_LOCAL_CONST_LOOP_STEP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 403 PLAIN_ADD_LOCAL_TO_ACC_AND_STORE */ LAYOUT_SLOT2,
  // 常量 / 本地算术累加循环步：累加、索引自增、与边界槽比较并回跳合并为一条。
  /* 404 ACCUM_ADD_CONST_LOOP_STEP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 405 ACCUM_ADD_CONST_LOOP_STEP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 406 ACCUM_SUB_CONST_LOOP_STEP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 407 ACCUM_SUB_CONST_LOOP_STEP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 408 ACCUM_MUL_CONST_LOOP_STEP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 409 ACCUM_MUL_CONST_LOOP_STEP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 410 ACCUM_DIV_CONST_LOOP_STEP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 411 ACCUM_DIV_CONST_LOOP_STEP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 412 ACCUM_MOD_CONST_LOOP_STEP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 413 ACCUM_MOD_CONST_LOOP_STEP */ LAYOUT_SLOT3_CONST_TARGET,
  /* 414 ACCUM_SUB_LOCAL_LOOP_STEP_SHORT */ LAYOUT_SLOT4_TARGET_I8,
  /* 415 ACCUM_SUB_LOCAL_LOOP_STEP */ LAYOUT_SLOT4_TARGET,
  /* 416 ACCUM_MULTIPLY_LOCAL_LOOP_STEP_SHORT */ LAYOUT_SLOT4_TARGET_I8,
  /* 417 ACCUM_MULTIPLY_LOCAL_LOOP_STEP */ LAYOUT_SLOT4_TARGET,
  /* 418 ACCUM_DIV_LOCAL_LOOP_STEP_SHORT */ LAYOUT_SLOT4_TARGET_I8,
  /* 419 ACCUM_DIV_LOCAL_LOOP_STEP */ LAYOUT_SLOT4_TARGET,
  /* 420 ACCUM_MOD_LOCAL_LOOP_STEP_SHORT */ LAYOUT_SLOT4_TARGET_I8,
  /* 421 ACCUM_MOD_LOCAL_LOOP_STEP */ LAYOUT_SLOT4_TARGET,
  /* 422 ACCUM_LOCAL_MUL_CONST_LOOP_STEP_SHORT */ LAYOUT_SLOT3_CONST_TARGET_I8,
  /* 423 ACCUM_LOCAL_MUL_CONST_LOOP_STEP */ LAYOUT_SLOT3_CONST_TARGET,
  // 数组 for-of 快路径迭代步 + 绑定初始化 + 累加融合。
  /* 424 ARRAY_INDEX_ACCUM_LOOP_STEP */ LAYOUT_SLOT4_TARGET,
  // 槽位属性写入 / 复合赋值：直接按槽位读写属性，不经过操作数栈。
  /* 425 SET_PROPERTY_LOCAL */ LAYOUT_SLOT3,
  /* 426 PROP_ACCUM_ADD_LOCAL */ LAYOUT_SLOT4,
  /* 427 PROP_ACCUM_SUB_LOCAL */ LAYOUT_SLOT4,
  /* 428 PROP_ACCUM_MUL_LOCAL */ LAYOUT_SLOT4,
  /* 429 PROP_ACCUM_DIV_LOCAL */ LAYOUT_SLOT4,
  /* 430 PROP_ACCUM_MOD_LOCAL */ LAYOUT_SLOT4,
  /* 431 PROP_ACCUM_ADD_CONST_LOCAL */ LAYOUT_SLOT3_CONST,
  /* 432 PROP_ACCUM_SUB_CONST_LOCAL */ LAYOUT_SLOT3_CONST,
  /* 433 PROP_ACCUM_MUL_CONST_LOCAL */ LAYOUT_SLOT3_CONST,
  /* 434 PROP_ACCUM_DIV_CONST_LOCAL */ LAYOUT_SLOT3_CONST,
  /* 435 PROP_ACCUM_MOD_CONST_LOCAL */ LAYOUT_SLOT3_CONST,
  // 条件跳转 / 栈顶值比较：槽位真值分支，以及栈顶值与常量比较后分支。
  /* 436 JUMP_IF_FALSE_LOCAL_SHORT */ LAYOUT_SLOT_TARGET_I8,
  /* 437 JUMP_IF_FALSE_LOCAL */ LAYOUT_SLOT_TARGET,
  /* 438 JUMP_IF_TRUE_LOCAL_SHORT */ LAYOUT_SLOT_TARGET_I8,
  /* 439 JUMP_IF_TRUE_LOCAL */ LAYOUT_SLOT_TARGET,
  /* 440 CMP_LESS_THAN_TOP_CONST_SHORT */ LAYOUT_CONST_TARGET_I8,
  /* 441 CMP_LESS_THAN_TOP_CONST */ LAYOUT_CONST_TARGET,
  /* 442 CMP_LESS_EQUAL_TOP_CONST_SHORT */ LAYOUT_CONST_TARGET_I8,
  /* 443 CMP_LESS_EQUAL_TOP_CONST */ LAYOUT_CONST_TARGET,
  /* 444 CMP_GREATER_THAN_TOP_CONST_SHORT */ LAYOUT_CONST_TARGET_I8,
  /* 445 CMP_GREATER_THAN_TOP_CONST */ LAYOUT_CONST_TARGET,
  /* 446 CMP_GREATER_EQUAL_TOP_CONST_SHORT */ LAYOUT_CONST_TARGET_I8,
  /* 447 CMP_GREATER_EQUAL_TOP_CONST */ LAYOUT_CONST_TARGET,
  /* 448 CMP_STRICT_EQUAL_TOP_CONST_SHORT */ LAYOUT_CONST_TARGET_I8,
  /* 449 CMP_STRICT_EQUAL_TOP_CONST */ LAYOUT_CONST_TARGET,
  /* 450 CMP_STRICT_NOT_EQUAL_TOP_CONST_SHORT */ LAYOUT_CONST_TARGET_I8,
  /* 451 CMP_STRICT_NOT_EQUAL_TOP_CONST */ LAYOUT_CONST_TARGET,
  /* 452 CMP_LOOSE_EQUAL_TOP_CONST_SHORT */ LAYOUT_CONST_TARGET_I8,
  /* 453 CMP_LOOSE_EQUAL_TOP_CONST */ LAYOUT_CONST_TARGET,
  /* 454 CMP_LOOSE_NOT_EQUAL_TOP_CONST_SHORT */ LAYOUT_CONST_TARGET_I8,
  /* 455 CMP_LOOSE_NOT_EQUAL_TOP_CONST */ LAYOUT_CONST_TARGET,
  // 值位置的局部槽比较：读取两个槽位，压入布尔结果。
  /* 456 LESS_THAN_LOCALS */ LAYOUT_SLOT2,
  /* 457 LESS_EQUAL_LOCALS */ LAYOUT_SLOT2,
  /* 458 GREATER_THAN_LOCALS */ LAYOUT_SLOT2,
  /* 459 GREATER_EQUAL_LOCALS */ LAYOUT_SLOT2,
  /* 460 STRICT_EQUAL_LOCALS */ LAYOUT_SLOT2,
  /* 461 STRICT_NOT_EQUAL_LOCALS */ LAYOUT_SLOT2,
  /* 462 LOOSE_EQUAL_LOCALS */ LAYOUT_SLOT2,
  /* 463 LOOSE_NOT_EQUAL_LOCALS */ LAYOUT_SLOT2,
  // 属性链两级常量键读取：把连续两次属性读取合并为一条指令。
  /* 464 GET_PROPERTY_LOCAL_CONST_CHAIN */ LAYOUT_SLOT_CONST2,
  /* 465 GET_PROPERTY_LOCAL_DYNAMIC_CONST */ LAYOUT_SLOT2_CONST,
  /* 466 GET_PROPERTY_CONST_CHAIN */ LAYOUT_CONST2,
  /* 467 LOOP_PLAN */ LAYOUT_CONST,
  /* 468 GUARD_SELF_CALLEE */ LAYOUT_NONE,
  /* 469 DUP_GET_PROPERTY_CONST */ LAYOUT_CONST,
  /* 470 CALL_METHOD_CONST */ LAYOUT_CONST,
  /* 471 SET_PROPERTY_CONST_LOCAL */ LAYOUT_SLOT2_CONST,
  /* 472 MAKE_OBJECT_KEYS */ LAYOUT_CONST,
  /* 473 SET_PROPERTY_CONST2_LOCAL */ LAYOUT_SLOT_CONST2,
  /* 474 OPTIONAL_GET_PROPERTY_CONST */ LAYOUT_SLOT2_CONST,
  /* 475 NULLISH_SELECT_LOCAL */ LAYOUT_SLOT_CONST,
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
 * （默认 2）。Opcode 自身固定占 2 字节。未知编号返回 -1。
 */
export function instructionSize(
  op: number,
  targetWidth: TargetWidth = 4,
  operandWidth: OperandWidth = 2,
): number {
  return layoutSize(opcodeLayout(op), targetWidth, operandWidth);
}

/** 按操作数形状算编码长度；{@link LAYOUT_INVALID} 返回 -1。 */
export function layoutSize(
  layout: number,
  targetWidth: number,
  operandWidth: number,
): number {
  // opcode 本身占 2 个字节，其余按形状计算操作数长度。
  const opcodeBytes = 2;
  switch (layout) {
    case LAYOUT_NONE:
      return opcodeBytes;
    case LAYOUT_CTOR:
      return opcodeBytes + 4;
    case LAYOUT_TARGET:
      return opcodeBytes + targetWidth;
    case LAYOUT_TARGET_I8:
      return opcodeBytes + 1;
    case LAYOUT_SLOT:
    case LAYOUT_CONST:
    case LAYOUT_NAME:
    case LAYOUT_ARGC:
      return opcodeBytes + operandWidth;
    case LAYOUT_SLOT_CONST:
      return opcodeBytes + 2 * operandWidth;
    case LAYOUT_SLOT2:
      return opcodeBytes + 2 * operandWidth;
    case LAYOUT_SLOT2_CONST:
      return opcodeBytes + 3 * operandWidth;
    case LAYOUT_SLOT3:
      return opcodeBytes + 3 * operandWidth;
    case LAYOUT_SLOT_TARGET:
      return opcodeBytes + operandWidth + targetWidth;
    case LAYOUT_SLOT_TARGET_I8:
      return opcodeBytes + operandWidth + 1;
    case LAYOUT_CONST_TARGET:
      return opcodeBytes + operandWidth + targetWidth;
    case LAYOUT_CONST_TARGET_I8:
      return opcodeBytes + operandWidth + 1;
    case LAYOUT_SLOT2_TARGET:
      return opcodeBytes + 2 * operandWidth + targetWidth;
    case LAYOUT_SLOT2_TARGET_I8:
      return opcodeBytes + 2 * operandWidth + 1;
    case LAYOUT_SLOT2_CONST_TARGET:
      return opcodeBytes + 3 * operandWidth + targetWidth;
    case LAYOUT_SLOT2_CONST_TARGET_I8:
      return opcodeBytes + 3 * operandWidth + 1;
    case LAYOUT_SLOT_CONST_TARGET:
      return opcodeBytes + 2 * operandWidth + targetWidth;
    case LAYOUT_SLOT_CONST_TARGET_I8:
      return opcodeBytes + 2 * operandWidth + 1;
    case LAYOUT_SLOT3_CONST_TARGET:
      return opcodeBytes + 4 * operandWidth + targetWidth;
    case LAYOUT_SLOT3_CONST_TARGET_I8:
      return opcodeBytes + 4 * operandWidth + 1;
    case LAYOUT_SLOT4_TARGET:
      return opcodeBytes + 4 * operandWidth + targetWidth;
    case LAYOUT_SLOT4_TARGET_I8:
      return opcodeBytes + 4 * operandWidth + 1;
    case LAYOUT_SLOT4:
    case LAYOUT_SLOT3_CONST:
      return opcodeBytes + 4 * operandWidth;
    case LAYOUT_SLOT_CONST2:
      return opcodeBytes + 3 * operandWidth;
    case LAYOUT_CONST2:
      return opcodeBytes + 2 * operandWidth;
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
      return 2;
    case LAYOUT_SLOT_TARGET:
    case LAYOUT_SLOT_TARGET_I8:
    case LAYOUT_CONST_TARGET:
    case LAYOUT_CONST_TARGET_I8:
      return 2 + operandWidth;
    case LAYOUT_SLOT2_TARGET:
    case LAYOUT_SLOT2_TARGET_I8:
    case LAYOUT_SLOT_CONST_TARGET:
    case LAYOUT_SLOT_CONST_TARGET_I8:
      return 2 + 2 * operandWidth;
    case LAYOUT_SLOT2_CONST_TARGET:
    case LAYOUT_SLOT2_CONST_TARGET_I8:
      return 2 + 3 * operandWidth;
    case LAYOUT_SLOT3_CONST_TARGET:
    case LAYOUT_SLOT3_CONST_TARGET_I8:
      return 2 + 4 * operandWidth;
    case LAYOUT_SLOT4_TARGET:
    case LAYOUT_SLOT4_TARGET_I8:
      return 2 + 4 * operandWidth;
    default:
      return -1;
  }
}

/** 该形状的跳转目标是 i8 相对偏移（相对操作数结束位置）还是绝对值。 */
export function isShortTarget(layout: number): boolean {
  return (
    layout === LAYOUT_TARGET_I8 ||
    layout === LAYOUT_SLOT_TARGET_I8 ||
    layout === LAYOUT_SLOT2_TARGET_I8 ||
    layout === LAYOUT_SLOT2_CONST_TARGET_I8 ||
    layout === LAYOUT_SLOT_CONST_TARGET_I8 ||
    layout === LAYOUT_SLOT3_CONST_TARGET_I8 ||
    layout === LAYOUT_SLOT4_TARGET_I8 ||
    layout === LAYOUT_CONST_TARGET_I8
  );
}

/** 短跳形状对应的长跳形状；非短跳形状原样返回。 */
export function widenLayout(layout: number): number {
  switch (layout) {
    case LAYOUT_TARGET_I8:
      return LAYOUT_TARGET;
    case LAYOUT_SLOT_TARGET_I8:
      return LAYOUT_SLOT_TARGET;
    case LAYOUT_CONST_TARGET_I8:
      return LAYOUT_CONST_TARGET;
    case LAYOUT_SLOT2_TARGET_I8:
      return LAYOUT_SLOT2_TARGET;
    case LAYOUT_SLOT2_CONST_TARGET_I8:
      return LAYOUT_SLOT2_CONST_TARGET;
    case LAYOUT_SLOT_CONST_TARGET_I8:
      return LAYOUT_SLOT_CONST_TARGET;
    case LAYOUT_SLOT3_CONST_TARGET_I8:
      return LAYOUT_SLOT3_CONST_TARGET;
    case LAYOUT_SLOT4_TARGET_I8:
      return LAYOUT_SLOT4_TARGET;
    default:
      return layout;
  }
}

/**
 * 短跳 opcode 对应的长跳 opcode。
 *
 * PLAIN_CMP_*_SHORT（无保护比较短跳）没有对应的长跳变体，返回 -1；
 * 其余短跳与长跳在编号表中相邻（长跳 = 短跳 + 1），只有 JUMP / JUMP_IF_FALSE
 * 两个早期指令是负偏移。编号由 isa-format 测试守护。
 */
export function widenShortOpcode(op: number): number {
  if (op === 74) return 66;
  if (op === 75) return 67;
  if (
    op === 326 ||
    op === 327 ||
    op === 332 ||
    op === 333 ||
    (op >= 371 && op <= 374)
  ) {
    return -1;
  }
  return op + 1;
}

/** 该形状在跳转目标之前有几个 u16 操作数（0–4）。 */
export function operandCount(layout: number): number {
  switch (layout) {
    case LAYOUT_SLOT:
    case LAYOUT_CONST:
    case LAYOUT_NAME:
    case LAYOUT_ARGC:
    case LAYOUT_SLOT_TARGET:
    case LAYOUT_SLOT_TARGET_I8:
    case LAYOUT_CONST_TARGET:
    case LAYOUT_CONST_TARGET_I8:
      return 1;
    case LAYOUT_SLOT2:
    case LAYOUT_SLOT2_TARGET:
    case LAYOUT_SLOT2_TARGET_I8:
    case LAYOUT_SLOT_CONST:
    case LAYOUT_SLOT_CONST_TARGET:
    case LAYOUT_SLOT_CONST_TARGET_I8:
    case LAYOUT_CONST2:
      return 2;
    case LAYOUT_SLOT3:
    case LAYOUT_SLOT2_CONST_TARGET:
    case LAYOUT_SLOT2_CONST_TARGET_I8:
    case LAYOUT_SLOT2_CONST:
    case LAYOUT_SLOT_CONST2:
      return 3;
    case LAYOUT_SLOT3_CONST_TARGET:
    case LAYOUT_SLOT3_CONST_TARGET_I8:
      return 4;
    case LAYOUT_SLOT4_TARGET:
    case LAYOUT_SLOT4_TARGET_I8:
    case LAYOUT_SLOT4:
    case LAYOUT_SLOT3_CONST:
      return 4;
    default:
      return 0;
  }
}
