/**
 * 逻辑指令集（Logical ISA）的**语义层**：编号、名字、特性归属、人读标签。
 *
 * 这里定义的是“逻辑 Opcode”，即编译器前端与反汇编器看到的稳定编号。
 * 物理 Opcode（混淆后的随机编号）在构建期由映射产生，绝不能在前端硬编码。
 *
 * 分层约定（见 `opcodes.ts`）：
 * - **数值层** `opcodes.ts`：操作数形状、编码长度、跳转位置。运行时（解码器）
 *   直接引用，**不含任何字符串**。
 * - **语义层** 本文件：名字、特性归属、反汇编标签。只服务编译器与工具，
 *   绝不进入运行时包（`scripts/check-runtime-strings.mjs` 守住这条边界）。
 *
 * 名字只写一次——就是下面 `OP` 的键；`opcodeName` 据此反查，不再维护第二份
 * `name: "..."` 副本（历史上那张表有 197 条重复字符串，且整包被拖进运行时）。
 */

import {
  LAYOUT_ARGC,
  LAYOUT_CONST,
  LAYOUT_CTOR,
  LAYOUT_NAME,
  LAYOUT_NONE,
  LAYOUT_SLOT,
  LAYOUT_SLOT2,
  LAYOUT_SLOT2_CONST_TARGET,
  LAYOUT_SLOT2_CONST_TARGET_I8,
  LAYOUT_SLOT2_TARGET,
  LAYOUT_SLOT2_TARGET_I8,
  LAYOUT_SLOT3,
  LAYOUT_TARGET,
  LAYOUT_TARGET_I8,
  OPCODE_COUNT,
  instructionSize,
  isOpcode,
  opcodeLayout,
} from "./opcodes.js";

export { OPCODE_COUNT, instructionSize, isOpcode, opcodeLayout };
/** 逻辑 Opcode 编号表。新增指令只在末尾追加，避免破坏既有编号。 */
export const OP = {
  NOP: 0,
  PUSH_CONST: 1,
  PUSH_UNDEFINED: 2,
  LOAD_LOCAL: 3,
  STORE_LOCAL: 4,
  LOAD_GLOBAL: 5,
  GET_PROP: 6,
  SET_PROP: 7,
  DUP: 8,
  POP: 9,
  ADD: 10,
  SUB: 11,
  MUL: 12,
  DIV: 13,
  STRICT_EQ: 14,
  LT: 15,
  NOT: 16,
  NEG: 17,
  JUMP: 18,
  JUMP_IF_FALSE: 19,
  CALL: 20,
  RETURN: 21,
  THROW: 22,
  HALT: 23,
  MOD: 24,
  STRICT_NEQ: 25,
  EQ: 26,
  NEQ: 27,
  GT: 28,
  LTE: 29,
  GTE: 30,
  LOAD_THIS: 31,
  NEW_OBJECT: 32,
  NEW_ARRAY: 33,
  TYPEOF: 34,
  VOID: 35,
  LOAD_UP: 36,
  STORE_UP: 37,
  MAKE_CLOSURE: 38,
  REST: 39,
  MAKE_CLASS: 40,
  CONSTRUCT: 41,
  AWAIT: 42,
  ADD_CONST: 43,
  SUB_CONST: 44,
  MUL_CONST: 45,
  DIV_CONST: 46,
  MOD_CONST: 47,
  BIT_AND: 48,
  BIT_OR: 49,
  BIT_XOR: 50,
  SHL: 51,
  SHR: 52,
  USHR: 53,
  BIT_NOT: 54,
  INSTANCEOF: 55,
  IN: 56,
  DELETE: 57,
  LOAD_ARGUMENTS: 58,
  EXP: 59,
  TO_NUMBER: 60,
  YIELD: 61,
  LOAD_HOME: 62,
  MAKE_METHOD: 63,
  GET_PROTO: 64,
  MAKE_DERIVED_CLASS: 65,
  GET_PRIV: 66,
  SET_PRIV: 67,
  GET_PRIV_STATIC: 68,
  SET_PRIV_STATIC: 69,
  USING: 70,
  DISPOSE: 71,
  LOAD_NEW_TARGET: 72,
  SUPER_CALL: 73,
  YIELD_DELEGATE: 74,
  LOAD_IMPORT_META: 75,
  DYNAMIC_IMPORT: 76,
  TYPEOF_GLOBAL: 77,
  SUPER_GET: 78,
  MAKE_ACCESSOR: 79,
  LOAD_DYNAMIC_HOME: 80,
  GET_ITERATOR: 81,
  ITERATOR_STEP: 82,
  ITERATOR_CLOSE: 83,
  /** 派生构造器 super() 后写入构造结果（栈顶值），供 RETURN 返回新 this。 */
  SET_CONSTRUCT_RESULT: 84,
  /** 以数组展开实参构造父类：栈 [fn, argsArray] → [result]。 */
  CONSTRUCT_SPREAD: 85,
  /** 私有字段声明初始化：安装品牌并写入初值（栈 [recv, value] → []）。 */
  INIT_PRIV: 86,
  /** 因 throw 完成而关闭迭代器：忽略 return 取值/调用过程中的所有错误。 */
  ITERATOR_CLOSE_THROW: 87,
  /** 弹出值，按 ToPropertyKey 转成字符串 / Symbol 后压回。 */
  TO_PROPERTY_KEY: 88,
  /** 定义数据属性：栈 [recv, key, value] → []，失败（如 prototype / 冻结对象）抛 TypeError。 */
  DEFINE_FIELD: 89,
  /** 弹出品牌值，附加到栈顶函数句柄的 brand 字段（类方法 / 访问器）。 */
  SET_HANDLE_BRAND: 90,
  /** 为当前 this 添加帧品牌（基类构造器入口；实例品牌初始化）。 */
  INIT_BRAND: 91,
  /** 弹出接收者并做 PrivateBrandCheck：帧品牌必须隶属于该对象，否则 TypeError。 */
  BRAND_CHECK: 92,
  /** 局部拷贝：栈不变，target = source（两个 u16 槽位）。 */
  COPY_LOCAL: 93,
  /** 以常量键取属性：弹出对象，压入 o[key]（u16 常量索引）。 */
  GET_PROP_CONST: 94,
  /** 连续读取两个局部槽位（两个 u16），一次分发压入两值。 */
  LOAD_LOCAL2: 95,
  /** 短跳转：操作数为 i8 相对偏移（相对操作数结束位置）。 */
  JUMP_SHORT: 96,
  /** 短条件跳转：弹出条件为假时按 i8 相对偏移跳转。 */
  JUMP_IF_FALSE_SHORT: 97,
  /** 派生构造器 this 未初始化检查：未初始化时抛 ReferenceError，无栈效应。 */
  SUPER_CHECK_THIS: 101,
  /** super 属性写入：栈 [home, key, value] → []，receiver 为当前 this。 */
  SUPER_SET: 98,
  /** 把局部槽标记为不可变绑定（类名内部绑定）。 */
  MAKE_CONST: 99,
  /** 私有字段存在性检查（`#x in obj`）：弹出对象，压入布尔。 */
  HAS_PRIV: 100,
  /** 检查 using 释放阶段捕获的异常：若 frame.disposeError 有值则抛出，用于 SuppressedError 合并。 */
  CHECK_DISPOSE_ERROR: 102,
  /** 为循环变量的绑定换一个新 Cell：实现 let/const 每轮迭代的独立绑定。 */
  REFRESH_BINDING: 103,
  /** 把绑定标记为 let/const/class（TDZ）：初始化前读写抛 ReferenceError。 */
  MARK_TDZ: 104,
  /** 声明初始化：写入绑定并清除 TDZ；不触发“赋值到未初始化绑定”检查。 */
  INIT_BINDING: 105,
  /** 类继承检查：弹出父类值，非构造器（且非 null）抛 TypeError。 */
  CHECK_CONSTRUCTOR: 106,
  /** for-in 键快照：按规范枚举自身与原型链的可枚举字符串键（null/undefined 视为空）。 */
  FOR_IN_KEYS: 107,
  /** 初始化命名函数表达式名称绑定：将当前函数句柄写入指定槽并标记 fnNameBinding。 */
  INIT_FN_NAME: 108,
  /** ToNumeric：弹出值，BigInt 原样保留，其余按 ToNumber 转换后压回。 */
  TO_NUMERIC: 109,
  /** 数值自增：弹出 number/bigint，压回 +1（BigInt 用 1n）。 */
  INC_NUMERIC: 110,
  /** 数值自减：弹出 number/bigint，压回 -1（BigInt 用 -1n）。 */
  DEC_NUMERIC: 111,
  /** 读取按源码位置缓存的模板对象；未命中时压入 undefined。 */
  LOAD_TEMPLATE_CACHE: 112,
  /** 写入模板对象缓存（弹出对象后压回，便于继续使用）。 */
  STORE_TEMPLATE_CACHE: 113,
  /** 用 cooked/raw 数组构造冻结的模板对象（raw 为不可枚举/不可写/不可配置）。 */
  MAKE_TEMPLATE_OBJECT: 114,
  /** 读取两个局部槽并相加压栈：栈 [] → [a + b]。 */
  ADD_LOCALS: 115,
  /** 读取局部槽；未初始化 / 越界时压入 undefined（using 清理用）。 */
  LOAD_LOCAL_OPTIONAL: 116,
  /** 全局代码模式：把顶层 var / 函数名声明为全局对象属性（不可配置）。 */
  DECLARE_GLOBAL_VAR: 117,
  /** 全局代码模式：弹出值并写入同名全局属性（用 Reflect.set 保留普通写入语义）。 */
  SET_GLOBAL_VAR: 118,
  /** 对象字面量 `__proto__: v`：v 是对象或 null 时设置原型，否则忽略。 */
  SET_PROTO_LITERAL: 119,
  /** 读取两个局部槽并相减压栈：栈 [] → [a - b]。 */
  SUB_LOCALS: 120,
  /** 读取两个局部槽并相乘压栈：栈 [] → [a * b]。 */
  MUL_LOCALS: 121,
  /** 由栈顶连续 count 个值构造稠密数组（保持原顺序）。 */
  MAKE_ARRAY: 122,
  /** 由栈顶连续 count 对 key/value 构造对象（键按 ToPropertyKey 转换）。 */
  MAKE_OBJECT: 123,
  /** 弹出 [obj, key, value]，以固定数据属性描述符写入 obj。 */
  DEFINE_DATA_PROPERTY: 124,
  /** 弹出 [arr, value]，以 arr.length 为键追加元素（保留 [[Set]] 语义）。 */
  ARRAY_PUSH: 125,
  /** 栈顶函数句柄的 name 按固定描述符设置：[fn] → [fn]。操作数为常量池索引。 */
  SET_FUNCTION_NAME: 126,
  COPY_DATA_EXCLUDED: 128,
  /** 全局代码顶层词法声明：把槽位绑定登记到 realm 的全局词法环境（操作数：名字索引 + 槽位）。 */
  DECLARE_GLOBAL_LEX: 130,
  /** 弹出同步迭代器，压入 AsyncFromSyncIterator 包装（for-await 回退路径）。 */
  ASYNC_FROM_SYNC: 131,
  /** 引用键规范化：栈 [base, key] → [propertyKey]。
   * 先做 base 的 null/undefined 检查（规范 GetValue 顺序），再把 key 转成 property key。
   * 供复合赋值 / 逻辑赋值 / ++ 复用同一个已转换的键，避免读写各做一次 ToPropertyKey。 */
  PREPARE_REF_KEY: 132,
  INIT_PRIV_STATIC: 133,
  /** 解析全局名：栈 [] → [boolean]。全局属性或 realm 的全局词法绑定存在时为 true。 */
  RESOLVE_GLOBAL: 134,
  /** 弹出值写入全局名并压回：优先写全局属性，找不到属性但存在 realm 的全局词法绑定时写该绑定。 */
  SET_GLOBAL_REF: 135,
  /**
   * 局部槽自增：把「读取 → ToNumeric → +1 → 写回」合成一条指令，无栈效应。
   *
   * 只用于**结果被丢弃**的 `x++` / `++x`（语句位置的更新表达式）。这是
   * `for (let i = 0; …; i++)` 的固定形状：原先要 4 条指令
   * （`LOAD_LOCAL` / `TO_NUMERIC` / `INC_NUMERIC` / `STORE_LOCAL`，8 字节），
   * 合成后 1 条指令 2 字节。
   */
  INC_LOCAL: 136,
  /** 局部槽自减，语义与 INC_LOCAL 对称。 */
  DEC_LOCAL: 137,
  /**
   * 两个槽位比较 + 「为假则短跳转」。
   *
   * 布局 `[op][first][second][rel i8]`：读取两个槽位做 `first < second`，结果为
   * 假时按 i8 相对偏移跳转，为真时继续执行。由 `LOAD_LOCAL2` + `LT` +
   * `JUMP_IF_FALSE_SHORT`（6 字节、三次分发）融合而来，融合后 4 字节、一次分发。
   *
   * 语义必须与三段展开逐项一致：两个槽位的 TDZ 检查在前（任一无初始化即抛
   * ReferenceError），比较运算符本身可能调用用户代码，最后才按结果跳转。
   * `_SHORT` 与 `JUMP_IF_FALSE_SHORT` 同义：越界时由 build() 升格为不带后缀的
   * 绝对跳转形态。其余比较运算符的同族指令见下方的 `CMP_*_LOCALS`。
   */
  CMP_LT_LOCALS_SHORT: 138,
  CMP_LT_LOCALS: 139,
  CMP_GT_LOCALS_SHORT: 140,
  CMP_GT_LOCALS: 141,
  CMP_LE_LOCALS_SHORT: 142,
  CMP_LE_LOCALS: 143,
  CMP_GE_LOCALS_SHORT: 144,
  CMP_GE_LOCALS: 145,
  CMP_SEQ_LOCALS_SHORT: 146,
  CMP_SEQ_LOCALS: 147,
  CMP_SNE_LOCALS_SHORT: 148,
  CMP_SNE_LOCALS: 149,
  CMP_EQ_LOCALS_SHORT: 150,
  CMP_EQ_LOCALS: 151,
  CMP_NE_LOCALS_SHORT: 152,
  CMP_NE_LOCALS: 153,
  /** 读取两个局部槽并相除压栈：栈 [] → [a / b]。 */
  DIV_LOCALS: 154,
  /** 读取两个局部槽并取模压栈：栈 [] → [a % b]。 */
  MOD_LOCALS: 155,
  /**
   * 累加：`[op][first][second]`，把 `first = first op second` 合成一条指令。
   *
   * 由 `*-locals first second; store-local first` 融合而来（`s += i` 的形态）。
   * 展开形态是 8 字节（ADD_LOCALS 5B + STORE_LOCAL 3B）两次分发，融合后 5B。
   *
   * 运行时顺序：读 first / second（TDZ 检查）→ 计算（可能调用用户 valueOf）
   * → 检查 first 的 constant / fnNameBinding / tdz → 写回。顺序换了会改变
   * 抛错时机，例如 const 赋值必须在 valueOf 之后抛 TypeError。
   */
  ADD_ACCUM_LOCAL: 156,
  SUB_ACCUM_LOCAL: 157,
  MUL_ACCUM_LOCAL: 158,
  DIV_ACCUM_LOCAL: 159,
  MOD_ACCUM_LOCAL: 160,
  /**
   * 常量累加：`[op][slot][constIndex]`，把
   * `load-local slot; <op>_CONST constIndex; store-local slot` 合成一条。
   *
   * 操作数布局与 `*_ACCUM_LOCAL` 相同（两个 u16），运行时顺序也一致：
   * 读槽（TDZ）→ `slot op constant`（可能触发用户 valueOf）→ constant /
   * fnNameBinding / tdz 检查 → 写回。
   */
  ADD_CONST_ACCUM_LOCAL: 161,
  SUB_CONST_ACCUM_LOCAL: 162,
  MUL_CONST_ACCUM_LOCAL: 163,
  DIV_CONST_ACCUM_LOCAL: 164,
  MOD_CONST_ACCUM_LOCAL: 165,
  /**
   * 索引元素累加：`[op][target][base][index]`，把
   * `LOAD_LOCAL2 s arr; LOAD_LOCAL i; GET_PROP; BINARY op; STORE_LOCAL s`
   * 合成一条。运行时顺序照搬展开形态：读三槽（TDZ）→ 属性读取（含 getter /
   * 私有校验）→ 计算 → target 检查 → 写回。
   */
  ADD_ACCUM_LOCAL_INDEX: 167,
  SUB_ACCUM_LOCAL_INDEX: 168,
  MUL_ACCUM_LOCAL_INDEX: 169,
  DIV_ACCUM_LOCAL_INDEX: 170,
  MOD_ACCUM_LOCAL_INDEX: 171,
  /**
   * 槽位与槽位常量键属性比较 + 为假短跳转：
   * `[op][first][second][keyIndex][rel i8]`。
   * 由 `LOAD_LOCAL2; GET_PROP_CONST; BINARY; JUMP_IF_FALSE` 融合而来。
   */
  CMP_LT_LOCAL_PROP_SHORT: 172,
  CMP_LT_LOCAL_PROP: 173,
  CMP_GT_LOCAL_PROP_SHORT: 174,
  CMP_GT_LOCAL_PROP: 175,
  CMP_LE_LOCAL_PROP_SHORT: 176,
  CMP_LE_LOCAL_PROP: 177,
  CMP_GE_LOCAL_PROP_SHORT: 178,
  CMP_GE_LOCAL_PROP: 179,
  CMP_SEQ_LOCAL_PROP_SHORT: 180,
  CMP_SEQ_LOCAL_PROP: 181,
  CMP_SNE_LOCAL_PROP_SHORT: 182,
  CMP_SNE_LOCAL_PROP: 183,
  CMP_EQ_LOCAL_PROP_SHORT: 184,
  CMP_EQ_LOCAL_PROP: 185,
  CMP_NE_LOCAL_PROP_SHORT: 186,
  CMP_NE_LOCAL_PROP: 187,
  /**
   * 从局部槽位读常量键属性：`[op][slot][constIndex]`，压入属性值。
   *
   * 由 `LOAD_LOCAL slot; GET_PROP_CONST key` 融合而来（`obj.a` 的固定形状）。
   * 操作数与 `*_ACCUM_LOCAL` 同为 slot + u16 常量索引；运行时顺序照搬展开：
   * 读槽（TDZ）→ null/undefined 检查 → 私有 mangled 成员校验 → Reflect.get。
   */
  GET_PROP_LOCAL_CONST: 166,
  /**
   * `for…of` 专用的 GetIterator：弹出可迭代对象，压入迭代器。
   *
   * 完整实现 GetIterator 的三个抛错点（方法缺失 / 不可调用 / 返回值非对象），
   * 与 `GET_ITERATOR` 的差别就在这份完整性；内建数组且 `Symbol.iterator` 未被
   * 篡改时压入内部快速迭代器，后续 `ITERATOR_NEXT` 直接按下标取值。
   */
  ITERATOR_OPEN: 188,
  /**
   * `for…of` 专用的 IteratorStep + IteratorValue：`[op][iterator][next]`。
   *
   * 直接读两个槽位（循环前置块缓存的迭代器与 next），按「先 value、后 done」
   * 压入两个值（done 在栈顶，供 branch 直接消费）。展开形态是 CALL + 对象检查 + done 读取 + 分支 + value 读取
   * 共十余条指令，融合后一条。done 为真时不读 `value`，与规范的求值顺序一致。
   */
  ITERATOR_NEXT: 189,
  /**
   * 生成器 body 起点：执行到此挂起。
   *
   * 创建生成器对象时只执行参数初始化（prologue），到 body 起点停住，首次
   * `next()` 才继续。早先由帧上的 `pauseAt` 偏移与 `r.pos` 逐条比较实现，
   * 但那是主循环每一轮都要付的字段加载 + 比较；改成编译器在 prologue 末尾
   * 发射一条显式指令后，只有生成器会执行它。
   */
  PAUSE: 190,
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 比较，为假则跳转。
   *
   * `for (let i = 0; i < arr.length; i++)` 的回边原本是 inc-local + jump +
   * cmp-local-prop-const 两次分发，合并后每轮少一次分发。语义与展开形态一致
   * （先自增并做 TDZ / 常量检查，再读属性比较），操作数形状与 cmp-*-local-prop 相同。
   */
  INC_CMP_LT_LOCAL_PROP_SHORT: 191,
  INC_CMP_LT_LOCAL_PROP: 192,
  INC_CMP_LE_LOCAL_PROP_SHORT: 193,
  INC_CMP_LE_LOCAL_PROP: 194,
  /** 回边融合的本地比较版（循环上界是槽位而不是属性）。 */
  INC_CMP_LT_LOCALS_SHORT: 195,
  INC_CMP_LT_LOCALS: 196,
  INC_CMP_LE_LOCALS_SHORT: 197,
  INC_CMP_LE_LOCALS: 198,
} as const;

export type Opcode = (typeof OP)[keyof typeof OP];

/** 可选语法特性：按需组装运行时（`byteveil/runtime/core`）时可以裁掉的分组。 */
export type OptionalFeature = "classes" | "iterators" | "methods";

/**
 * opcode 处理器的归属位置。
 *
 * `core` 内联在主循环或登记在 `OP_HANDLERS`；`resources` / `delegation` 是
 * 代码组织上独立、但属于语言控制流（using 释放、`yield*` 委托）所以任何
 * 运行时都必须带上的特性模块；其余三个是按需可选特性。
 *
 * 这是「某个 opcode 的实现在哪」的唯一真源：`features.ts` 的特性清单由它派生，
 * `scripts/check-dispatch.mjs` 校验实际注册位置与标注一致。
 */
export type OpcodeOwner = "core" | "resources" | "delegation" | OptionalFeature;

/**
 * 编号 → 名称的反查表：名字只写在 `OP` 的键上，这里一次性展开。
 *
 * 只在编译器 / 工具侧构建（模块加载时遍历 197 个键），运行时不引用本模块。
 */
const NAME_BY_ID: (string | undefined)[] = [];
for (const [name, id] of Object.entries(OP)) NAME_BY_ID[id] = name;

/** 取 Opcode 的名称；未知编号回退为 `UNKNOWN_<n>`，便于诊断。 */
export function opcodeName(op: number): string {
  return NAME_BY_ID[op] ?? `UNKNOWN_${op}`;
}

/**
 * 可选特性的归属表：**只登记需要按需裁剪的指令**，未登记的一律属于核心运行时。
 *
 * 把它写成紧凑映射而不是每条指令一个 `{ name, operand, owner }` 条目，是为了
 * 让「哪些指令属于可选特性」一眼可见：这里 33 行就是全部可选指令。
 */
const FEATURE_OWNERS: Readonly<Record<number, Exclude<OpcodeOwner, "core">>> = {
  [OP.MAKE_CLASS]: "classes",
  [OP.MAKE_DERIVED_CLASS]: "classes",
  [OP.GET_PRIV]: "classes",
  [OP.SET_PRIV]: "classes",
  [OP.GET_PRIV_STATIC]: "classes",
  [OP.SET_PRIV_STATIC]: "classes",
  [OP.INIT_PRIV]: "classes",
  [OP.INIT_PRIV_STATIC]: "classes",
  [OP.INIT_BRAND]: "classes",
  [OP.BRAND_CHECK]: "classes",
  [OP.SET_HANDLE_BRAND]: "classes",
  [OP.HAS_PRIV]: "classes",
  [OP.CHECK_CONSTRUCTOR]: "classes",
  [OP.LOAD_HOME]: "methods",
  [OP.MAKE_METHOD]: "methods",
  [OP.GET_PROTO]: "methods",
  [OP.SUPER_GET]: "methods",
  [OP.SUPER_SET]: "methods",
  [OP.SUPER_CHECK_THIS]: "methods",
  [OP.MAKE_ACCESSOR]: "methods",
  [OP.DEFINE_FIELD]: "methods",
  [OP.SET_PROTO_LITERAL]: "methods",
  [OP.GET_ITERATOR]: "iterators",
  [OP.ITERATOR_STEP]: "iterators",
  [OP.ITERATOR_CLOSE]: "iterators",
  [OP.ITERATOR_CLOSE_THROW]: "iterators",
  [OP.ITERATOR_OPEN]: "iterators",
  [OP.ITERATOR_NEXT]: "iterators",
  [OP.ASYNC_FROM_SYNC]: "iterators",
  [OP.USING]: "resources",
  [OP.DISPOSE]: "resources",
  [OP.CHECK_DISPOSE_ERROR]: "resources",
  [OP.YIELD_DELEGATE]: "delegation",
};

/** 某条指令的处理器归属；未在归属表里登记即核心运行时。 */
export function opcodeOwner(op: number): OpcodeOwner {
  return FEATURE_OWNERS[op] ?? "core";
}

/**
 * 归属某个可选特性的 opcode 列表（按逻辑编号升序）。
 *
 * `features.ts` 的特性清单由此派生：特性归属只写在指令表一处，新增 opcode
 * 时不会漏登记或重复登记。
 */
export function featureOpcodes(feature: OptionalFeature): Opcode[] {
  const out: Opcode[] = [];
  for (const id of Object.keys(FEATURE_OWNERS)) {
    const op = Number(id) as Opcode;
    if (FEATURE_OWNERS[op] === feature) out.push(op);
  }
  return out.sort((a, b) => a - b);
}

/**
 * 操作数形状的人读标签（反汇编、文档与格式快照用，不参与执行）。
 *
 * 写法刻意选「操作数序列」而不是缩写：`slot,slot,const,target:i8` 能直接读出
 * 「两个槽位 + 常量下标 + 一字节相对跳转」，一眼就知道指令怎么编码。
 */
export function layoutLabel(layout: number): string {
  switch (layout) {
    case LAYOUT_NONE:
      return "none";
    case LAYOUT_SLOT:
      return "slot";
    case LAYOUT_CONST:
      return "const";
    case LAYOUT_NAME:
      return "name";
    case LAYOUT_ARGC:
      return "argc";
    case LAYOUT_SLOT2:
      return "slot,slot";
    case LAYOUT_SLOT3:
      return "slot,slot,slot";
    case LAYOUT_TARGET:
      return "target";
    case LAYOUT_TARGET_I8:
      return "target:i8";
    case LAYOUT_CTOR:
      return "ctor";
    case LAYOUT_SLOT2_TARGET:
      return "slot,slot,target";
    case LAYOUT_SLOT2_TARGET_I8:
      return "slot,slot,target:i8";
    case LAYOUT_SLOT2_CONST_TARGET:
      return "slot,slot,const,target";
    case LAYOUT_SLOT2_CONST_TARGET_I8:
      return "slot,slot,const,target:i8";
    default:
      return "<invalid>";
  }
}
