/**
 * 逻辑指令集（Logical ISA）。
 *
 * 这里定义的是“逻辑 Opcode”，即编译器前端与反汇编器看到的稳定编号。
 * 物理 Opcode（混淆后的随机编号）在构建期由映射产生，绝不能在前端硬编码。
 * 本阶段（M1）所有操作数统一采用定长 u32 小端编码，换取实现与校验的简单性；
 * 后续可替换为变长整数编码以压缩体积。
 */

import type { OperandWidth, TargetWidth } from "./container.js";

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

/** 操作数种类：决定指令编码后是否跟一个 u32 操作数及其含义。 */
export type OperandKind =
  | "none" // 无操作数
  | "const" // 常量池索引
  | "slot" // 局部槽位索引
  | "name" // 全局名（常量池中的字符串）索引
  | "target" // 绝对代码偏移（跳转目标）
  | "target-short" // i8 相对跳转偏移（相对操作数结束位置）
  | "slots2-target-short" // 两个槽位 + i8 相对跳转偏移
  | "slots2-target" // 两个槽位 + 绝对代码偏移
  | "slots3" // 三个槽位（累加的目标 / 接收者 / 索引）
  | "slots2" // 两个槽位（for-of 的迭代器与 next）
  | "slots2-const-target-short" // 两槽位 + 常量索引 + i8 相对跳转
  | "slots2-const-target" // 两槽位 + 常量索引 + 绝对跳转
  | "argc" // 调用参数个数
  | "ctor" // 构造器函数编号（可能为 NO_NAME，需 32 位）
  | "depth-index"; // 环境深度 + 单元索引（两个 u16）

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

export interface OpcodeInfo {
  readonly name: string;
  readonly operand: OperandKind;
  /** 处理器归属；缺省为核心解释器。 */
  readonly owner?: OpcodeOwner;
}

/** Opcode → 名称与操作数种类。反汇编、校验与解释器共用此表。 */
export const OPCODE_INFO: Readonly<Record<Opcode, OpcodeInfo>> = {
  [OP.NOP]: { name: "NOP", operand: "none" },
  [OP.PUSH_CONST]: { name: "PUSH_CONST", operand: "const" },
  [OP.PUSH_UNDEFINED]: { name: "PUSH_UNDEFINED", operand: "none" },
  [OP.LOAD_LOCAL]: { name: "LOAD_LOCAL", operand: "slot" },
  [OP.STORE_LOCAL]: { name: "STORE_LOCAL", operand: "slot" },
  [OP.LOAD_GLOBAL]: { name: "LOAD_GLOBAL", operand: "name" },
  [OP.GET_PROP]: { name: "GET_PROP", operand: "none" },
  [OP.SET_PROP]: { name: "SET_PROP", operand: "none" },
  [OP.DUP]: { name: "DUP", operand: "none" },
  [OP.POP]: { name: "POP", operand: "none" },
  [OP.ADD]: { name: "ADD", operand: "none" },
  [OP.SUB]: { name: "SUB", operand: "none" },
  [OP.MUL]: { name: "MUL", operand: "none" },
  [OP.DIV]: { name: "DIV", operand: "none" },
  [OP.STRICT_EQ]: { name: "STRICT_EQ", operand: "none" },
  [OP.LT]: { name: "LT", operand: "none" },
  [OP.NOT]: { name: "NOT", operand: "none" },
  [OP.NEG]: { name: "NEG", operand: "none" },
  [OP.JUMP]: { name: "JUMP", operand: "target" },
  [OP.JUMP_IF_FALSE]: { name: "JUMP_IF_FALSE", operand: "target" },
  [OP.JUMP_SHORT]: { name: "JUMP_SHORT", operand: "target-short" },
  [OP.JUMP_IF_FALSE_SHORT]: {
    name: "JUMP_IF_FALSE_SHORT",
    operand: "target-short",
  },
  [OP.SUPER_SET]: { name: "SUPER_SET", operand: "none", owner: "methods" },
  [OP.SUPER_CHECK_THIS]: {
    name: "SUPER_CHECK_THIS",
    operand: "none",
    owner: "methods",
  },
  [OP.MAKE_CONST]: { name: "MAKE_CONST", operand: "slot" },
  [OP.HAS_PRIV]: { name: "HAS_PRIV", operand: "slot", owner: "classes" },
  [OP.CHECK_DISPOSE_ERROR]: {
    name: "CHECK_DISPOSE_ERROR",
    operand: "none",
    owner: "resources",
  },
  [OP.REFRESH_BINDING]: { name: "REFRESH_BINDING", operand: "slot" },
  [OP.MARK_TDZ]: { name: "MARK_TDZ", operand: "slot" },
  [OP.INIT_BINDING]: { name: "INIT_BINDING", operand: "slot" },
  [OP.CHECK_CONSTRUCTOR]: {
    name: "CHECK_CONSTRUCTOR",
    operand: "none",
    owner: "classes",
  },
  [OP.FOR_IN_KEYS]: { name: "FOR_IN_KEYS", operand: "none" },
  [OP.INIT_FN_NAME]: { name: "INIT_FN_NAME", operand: "slot" },
  [OP.TO_NUMERIC]: { name: "TO_NUMERIC", operand: "none" },
  [OP.INC_NUMERIC]: { name: "INC_NUMERIC", operand: "none" },
  [OP.DEC_NUMERIC]: { name: "DEC_NUMERIC", operand: "none" },
  [OP.LOAD_TEMPLATE_CACHE]: { name: "LOAD_TEMPLATE_CACHE", operand: "const" },
  [OP.STORE_TEMPLATE_CACHE]: {
    name: "STORE_TEMPLATE_CACHE",
    operand: "const",
  },
  [OP.MAKE_TEMPLATE_OBJECT]: {
    name: "MAKE_TEMPLATE_OBJECT",
    operand: "none",
  },
  [OP.LOAD_LOCAL_OPTIONAL]: {
    name: "LOAD_LOCAL_OPTIONAL",
    operand: "slot",
  },
  [OP.DECLARE_GLOBAL_VAR]: {
    name: "DECLARE_GLOBAL_VAR",
    operand: "name",
  },
  [OP.SET_GLOBAL_VAR]: { name: "SET_GLOBAL_VAR", operand: "name" },
  [OP.SET_PROTO_LITERAL]: {
    name: "SET_PROTO_LITERAL",
    operand: "none",
    owner: "methods",
  },
  [OP.CALL]: { name: "CALL", operand: "argc" },
  [OP.RETURN]: { name: "RETURN", operand: "none" },
  [OP.THROW]: { name: "THROW", operand: "none" },
  [OP.HALT]: { name: "HALT", operand: "none" },
  [OP.MOD]: { name: "MOD", operand: "none" },
  [OP.STRICT_NEQ]: { name: "STRICT_NEQ", operand: "none" },
  [OP.EQ]: { name: "EQ", operand: "none" },
  [OP.NEQ]: { name: "NEQ", operand: "none" },
  [OP.GT]: { name: "GT", operand: "none" },
  [OP.LTE]: { name: "LTE", operand: "none" },
  [OP.GTE]: { name: "GTE", operand: "none" },
  [OP.LOAD_THIS]: { name: "LOAD_THIS", operand: "none" },
  [OP.NEW_OBJECT]: { name: "NEW_OBJECT", operand: "none" },
  [OP.NEW_ARRAY]: { name: "NEW_ARRAY", operand: "argc" },
  [OP.TYPEOF]: { name: "TYPEOF", operand: "none" },
  [OP.VOID]: { name: "VOID", operand: "none" },
  [OP.LOAD_UP]: { name: "LOAD_UP", operand: "depth-index" },
  [OP.STORE_UP]: { name: "STORE_UP", operand: "depth-index" },
  [OP.MAKE_CLOSURE]: { name: "MAKE_CLOSURE", operand: "argc" },
  [OP.REST]: { name: "REST", operand: "argc" },
  [OP.MAKE_CLASS]: { name: "MAKE_CLASS", operand: "ctor", owner: "classes" },
  [OP.CONSTRUCT]: { name: "CONSTRUCT", operand: "argc" },
  [OP.AWAIT]: { name: "AWAIT", operand: "none" },
  [OP.ADD_CONST]: { name: "ADD_CONST", operand: "const" },
  [OP.SUB_CONST]: { name: "SUB_CONST", operand: "const" },
  [OP.MUL_CONST]: { name: "MUL_CONST", operand: "const" },
  [OP.DIV_CONST]: { name: "DIV_CONST", operand: "const" },
  [OP.MOD_CONST]: { name: "MOD_CONST", operand: "const" },
  [OP.BIT_AND]: { name: "BIT_AND", operand: "none" },
  [OP.BIT_OR]: { name: "BIT_OR", operand: "none" },
  [OP.BIT_XOR]: { name: "BIT_XOR", operand: "none" },
  [OP.SHL]: { name: "SHL", operand: "none" },
  [OP.SHR]: { name: "SHR", operand: "none" },
  [OP.USHR]: { name: "USHR", operand: "none" },
  [OP.BIT_NOT]: { name: "BIT_NOT", operand: "none" },
  [OP.INSTANCEOF]: { name: "INSTANCEOF", operand: "none" },
  [OP.IN]: { name: "IN", operand: "none" },
  [OP.DELETE]: { name: "DELETE", operand: "none" },
  [OP.LOAD_ARGUMENTS]: { name: "LOAD_ARGUMENTS", operand: "none" },
  [OP.EXP]: { name: "EXP", operand: "none" },
  [OP.TO_NUMBER]: { name: "TO_NUMBER", operand: "none" },
  [OP.YIELD]: { name: "YIELD", operand: "none" },
  [OP.LOAD_HOME]: { name: "LOAD_HOME", operand: "none", owner: "methods" },
  [OP.MAKE_METHOD]: {
    name: "MAKE_METHOD",
    operand: "argc",
    owner: "methods",
  },
  [OP.GET_PROTO]: { name: "GET_PROTO", operand: "none", owner: "methods" },
  [OP.MAKE_DERIVED_CLASS]: {
    name: "MAKE_DERIVED_CLASS",
    operand: "ctor",
    owner: "classes",
  },
  [OP.GET_PRIV]: { name: "GET_PRIV", operand: "slot", owner: "classes" },
  [OP.SET_PRIV]: { name: "SET_PRIV", operand: "slot", owner: "classes" },
  [OP.GET_PRIV_STATIC]: {
    name: "GET_PRIV_STATIC",
    operand: "slot",
    owner: "classes",
  },
  [OP.SET_PRIV_STATIC]: {
    name: "SET_PRIV_STATIC",
    operand: "slot",
    owner: "classes",
  },
  [OP.USING]: { name: "USING", operand: "slot", owner: "resources" }, // slot 存储 async 标志
  [OP.DISPOSE]: { name: "DISPOSE", operand: "slot", owner: "resources" }, // slot 存储 async 标志
  [OP.LOAD_NEW_TARGET]: { name: "LOAD_NEW_TARGET", operand: "none" },
  [OP.SUPER_CALL]: { name: "SUPER_CALL", operand: "slot" }, // slot 存储 argc
  [OP.YIELD_DELEGATE]: {
    name: "YIELD_DELEGATE",
    operand: "none",
    owner: "delegation",
  },
  [OP.LOAD_IMPORT_META]: { name: "LOAD_IMPORT_META", operand: "none" },
  [OP.DYNAMIC_IMPORT]: { name: "DYNAMIC_IMPORT", operand: "slot" }, // slot 存储 argc
  [OP.TYPEOF_GLOBAL]: { name: "TYPEOF_GLOBAL", operand: "none" },
  [OP.SUPER_GET]: { name: "SUPER_GET", operand: "none", owner: "methods" },
  [OP.MAKE_ACCESSOR]: {
    name: "MAKE_ACCESSOR",
    operand: "slot",
    owner: "methods",
  }, // slot 存储 function
  [OP.LOAD_DYNAMIC_HOME]: { name: "LOAD_DYNAMIC_HOME", operand: "none" },
  [OP.GET_ITERATOR]: {
    name: "GET_ITERATOR",
    operand: "none",
    owner: "iterators",
  },
  [OP.ITERATOR_STEP]: {
    name: "ITERATOR_STEP",
    operand: "none",
    owner: "iterators",
  },
  [OP.ITERATOR_CLOSE]: {
    name: "ITERATOR_CLOSE",
    operand: "none",
    owner: "iterators",
  },
  [OP.ITERATOR_CLOSE_THROW]: {
    name: "ITERATOR_CLOSE_THROW",
    operand: "none",
    owner: "iterators",
  },
  [OP.SET_CONSTRUCT_RESULT]: { name: "SET_CONSTRUCT_RESULT", operand: "none" },
  [OP.CONSTRUCT_SPREAD]: { name: "CONSTRUCT_SPREAD", operand: "none" },
  [OP.INIT_PRIV]: { name: "INIT_PRIV", operand: "slot", owner: "classes" },
  [OP.TO_PROPERTY_KEY]: { name: "TO_PROPERTY_KEY", operand: "none" },
  [OP.DEFINE_FIELD]: {
    name: "DEFINE_FIELD",
    operand: "none",
    owner: "methods",
  },
  [OP.SET_HANDLE_BRAND]: {
    name: "SET_HANDLE_BRAND",
    operand: "none",
    owner: "classes",
  },
  [OP.INIT_BRAND]: { name: "INIT_BRAND", operand: "none", owner: "classes" },
  [OP.BRAND_CHECK]: {
    name: "BRAND_CHECK",
    operand: "argc",
    owner: "classes",
  },
  [OP.COPY_LOCAL]: { name: "COPY_LOCAL", operand: "depth-index" },
  [OP.GET_PROP_CONST]: { name: "GET_PROP_CONST", operand: "const" },
  [OP.LOAD_LOCAL2]: { name: "LOAD_LOCAL2", operand: "depth-index" },
  [OP.ADD_LOCALS]: { name: "ADD_LOCALS", operand: "depth-index" },
  [OP.SUB_LOCALS]: { name: "SUB_LOCALS", operand: "depth-index" },
  [OP.MUL_LOCALS]: { name: "MUL_LOCALS", operand: "depth-index" },
  [OP.DIV_LOCALS]: { name: "DIV_LOCALS", operand: "depth-index" },
  [OP.MOD_LOCALS]: { name: "MOD_LOCALS", operand: "depth-index" },
  [OP.MAKE_ARRAY]: { name: "MAKE_ARRAY", operand: "argc" },
  [OP.MAKE_OBJECT]: { name: "MAKE_OBJECT", operand: "argc" },
  [OP.DEFINE_DATA_PROPERTY]: {
    name: "DEFINE_DATA_PROPERTY",
    operand: "none",
  },
  [OP.ARRAY_PUSH]: { name: "ARRAY_PUSH", operand: "none" },
  [OP.SET_FUNCTION_NAME]: { name: "SET_FUNCTION_NAME", operand: "const" },
  [OP.COPY_DATA_EXCLUDED]: { name: "COPY_DATA_EXCLUDED", operand: "argc" },
  // 两个 u16：名字常量索引 + 槽位。复用 depth-index 的编码形状（常量池打乱时
  // 由 transform 负责重映射第一个操作数）。
  [OP.DECLARE_GLOBAL_LEX]: {
    name: "DECLARE_GLOBAL_LEX",
    operand: "depth-index",
  },
  [OP.ASYNC_FROM_SYNC]: {
    name: "ASYNC_FROM_SYNC",
    operand: "none",
    owner: "iterators",
  },
  [OP.PREPARE_REF_KEY]: {
    name: "PREPARE_REF_KEY",
    operand: "none",
  },
  [OP.INIT_PRIV_STATIC]: {
    name: "INIT_PRIV_STATIC",
    operand: "slot",
    owner: "classes",
  },
  [OP.RESOLVE_GLOBAL]: { name: "RESOLVE_GLOBAL", operand: "name" },
  [OP.SET_GLOBAL_REF]: { name: "SET_GLOBAL_REF", operand: "name" },
  [OP.INC_LOCAL]: { name: "INC_LOCAL", operand: "slot" },
  [OP.DEC_LOCAL]: { name: "DEC_LOCAL", operand: "slot" },
  [OP.CMP_LT_LOCALS_SHORT]: {
    name: "CMP_LT_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.CMP_LT_LOCALS]: { name: "CMP_LT_LOCALS", operand: "slots2-target" },
  [OP.CMP_GT_LOCALS_SHORT]: {
    name: "CMP_GT_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.CMP_GT_LOCALS]: { name: "CMP_GT_LOCALS", operand: "slots2-target" },
  [OP.CMP_LE_LOCALS_SHORT]: {
    name: "CMP_LE_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.CMP_LE_LOCALS]: { name: "CMP_LE_LOCALS", operand: "slots2-target" },
  [OP.CMP_GE_LOCALS_SHORT]: {
    name: "CMP_GE_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.CMP_GE_LOCALS]: { name: "CMP_GE_LOCALS", operand: "slots2-target" },
  [OP.CMP_SEQ_LOCALS_SHORT]: {
    name: "CMP_SEQ_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.CMP_SEQ_LOCALS]: { name: "CMP_SEQ_LOCALS", operand: "slots2-target" },
  [OP.CMP_SNE_LOCALS_SHORT]: {
    name: "CMP_SNE_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.CMP_SNE_LOCALS]: { name: "CMP_SNE_LOCALS", operand: "slots2-target" },
  [OP.CMP_EQ_LOCALS_SHORT]: {
    name: "CMP_EQ_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.CMP_EQ_LOCALS]: { name: "CMP_EQ_LOCALS", operand: "slots2-target" },
  [OP.CMP_NE_LOCALS_SHORT]: {
    name: "CMP_NE_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.CMP_NE_LOCALS]: { name: "CMP_NE_LOCALS", operand: "slots2-target" },
  [OP.ADD_ACCUM_LOCAL]: { name: "ADD_ACCUM_LOCAL", operand: "depth-index" },
  [OP.SUB_ACCUM_LOCAL]: { name: "SUB_ACCUM_LOCAL", operand: "depth-index" },
  [OP.MUL_ACCUM_LOCAL]: { name: "MUL_ACCUM_LOCAL", operand: "depth-index" },
  [OP.DIV_ACCUM_LOCAL]: { name: "DIV_ACCUM_LOCAL", operand: "depth-index" },
  [OP.MOD_ACCUM_LOCAL]: { name: "MOD_ACCUM_LOCAL", operand: "depth-index" },
  [OP.ADD_CONST_ACCUM_LOCAL]: {
    name: "ADD_CONST_ACCUM_LOCAL",
    operand: "depth-index",
  },
  [OP.SUB_CONST_ACCUM_LOCAL]: {
    name: "SUB_CONST_ACCUM_LOCAL",
    operand: "depth-index",
  },
  [OP.MUL_CONST_ACCUM_LOCAL]: {
    name: "MUL_CONST_ACCUM_LOCAL",
    operand: "depth-index",
  },
  [OP.DIV_CONST_ACCUM_LOCAL]: {
    name: "DIV_CONST_ACCUM_LOCAL",
    operand: "depth-index",
  },
  [OP.MOD_CONST_ACCUM_LOCAL]: {
    name: "MOD_CONST_ACCUM_LOCAL",
    operand: "depth-index",
  },
  [OP.GET_PROP_LOCAL_CONST]: {
    name: "GET_PROP_LOCAL_CONST",
    operand: "depth-index",
  },
  [OP.ADD_ACCUM_LOCAL_INDEX]: {
    name: "ADD_ACCUM_LOCAL_INDEX",
    operand: "slots3",
  },
  [OP.SUB_ACCUM_LOCAL_INDEX]: {
    name: "SUB_ACCUM_LOCAL_INDEX",
    operand: "slots3",
  },
  [OP.MUL_ACCUM_LOCAL_INDEX]: {
    name: "MUL_ACCUM_LOCAL_INDEX",
    operand: "slots3",
  },
  [OP.DIV_ACCUM_LOCAL_INDEX]: {
    name: "DIV_ACCUM_LOCAL_INDEX",
    operand: "slots3",
  },
  [OP.MOD_ACCUM_LOCAL_INDEX]: {
    name: "MOD_ACCUM_LOCAL_INDEX",
    operand: "slots3",
  },
  [OP.CMP_LT_LOCAL_PROP_SHORT]: {
    name: "CMP_LT_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.CMP_LT_LOCAL_PROP]: {
    name: "CMP_LT_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.CMP_GT_LOCAL_PROP_SHORT]: {
    name: "CMP_GT_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.CMP_GT_LOCAL_PROP]: {
    name: "CMP_GT_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.CMP_LE_LOCAL_PROP_SHORT]: {
    name: "CMP_LE_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.CMP_LE_LOCAL_PROP]: {
    name: "CMP_LE_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.CMP_GE_LOCAL_PROP_SHORT]: {
    name: "CMP_GE_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.CMP_GE_LOCAL_PROP]: {
    name: "CMP_GE_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.CMP_SEQ_LOCAL_PROP_SHORT]: {
    name: "CMP_SEQ_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.CMP_SEQ_LOCAL_PROP]: {
    name: "CMP_SEQ_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.CMP_SNE_LOCAL_PROP_SHORT]: {
    name: "CMP_SNE_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.CMP_SNE_LOCAL_PROP]: {
    name: "CMP_SNE_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.CMP_EQ_LOCAL_PROP_SHORT]: {
    name: "CMP_EQ_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.CMP_EQ_LOCAL_PROP]: {
    name: "CMP_EQ_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.CMP_NE_LOCAL_PROP_SHORT]: {
    name: "CMP_NE_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.CMP_NE_LOCAL_PROP]: {
    name: "CMP_NE_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.ITERATOR_OPEN]: {
    name: "ITERATOR_OPEN",
    operand: "none",
    owner: "iterators",
  },
  [OP.ITERATOR_NEXT]: {
    name: "ITERATOR_NEXT",
    operand: "slots2",
    owner: "iterators",
  },
  [OP.PAUSE]: { name: "PAUSE", operand: "none" },
  [OP.INC_CMP_LT_LOCAL_PROP_SHORT]: {
    name: "INC_CMP_LT_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.INC_CMP_LT_LOCAL_PROP]: {
    name: "INC_CMP_LT_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.INC_CMP_LE_LOCAL_PROP_SHORT]: {
    name: "INC_CMP_LE_LOCAL_PROP_SHORT",
    operand: "slots2-const-target-short",
  },
  [OP.INC_CMP_LE_LOCAL_PROP]: {
    name: "INC_CMP_LE_LOCAL_PROP",
    operand: "slots2-const-target",
  },
  [OP.INC_CMP_LT_LOCALS_SHORT]: {
    name: "INC_CMP_LT_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.INC_CMP_LT_LOCALS]: {
    name: "INC_CMP_LT_LOCALS",
    operand: "slots2-target",
  },
  [OP.INC_CMP_LE_LOCALS_SHORT]: {
    name: "INC_CMP_LE_LOCALS_SHORT",
    operand: "slots2-target-short",
  },
  [OP.INC_CMP_LE_LOCALS]: {
    name: "INC_CMP_LE_LOCALS",
    operand: "slots2-target",
  },
};

/**
 * 归属某个可选特性的 opcode 列表（按逻辑编号升序）。
 *
 * `features.ts` 的特性清单由此派生：特性归属只写在指令表一处，新增 opcode
 * 时不会漏登记或重复登记。未标注 `feature` 的 opcode 属于核心运行时。
 */
export function featureOpcodes(feature: OptionalFeature): Opcode[] {
  const out: Opcode[] = [];
  for (const [id, info] of Object.entries(OPCODE_INFO)) {
    if (info.owner === feature) out.push(Number(id) as Opcode);
  }
  return out.sort((a, b) => a - b);
}

/** 判断给定字节是否为已知的逻辑 Opcode。 */
export function isOpcode(value: number): value is Opcode {
  return Object.prototype.hasOwnProperty.call(OPCODE_INFO, value);
}

/** 取 Opcode 的名称；未知编号回退为 `UNKNOWN_<n>`，便于诊断。 */
export function opcodeName(op: number): string {
  return isOpcode(op) ? OPCODE_INFO[op].name : `UNKNOWN_${op}`;
}

/**
 * 指令编码长度：1 字节 Opcode + 操作数。
 * - none：1
 * - target（跳转绝对偏移）：5（u32）
 * - depth-index：5（两个 u16）
 * - 其余（slot / const / name / argc）：3（u16）
 */
/**
 * 逻辑 Opcode 编码后的字节长度。
 * `targetWidth` 决定跳转目标位宽（默认 4），`operandWidth` 决定其余操作数位宽（默认 2）。
 */
export function instructionSize(
  op: number,
  targetWidth: TargetWidth = 4,
  operandWidth: OperandWidth = 2,
): number {
  if (!isOpcode(op)) return -1;
  const operand = OPCODE_INFO[op].operand;
  if (operand === "none") return 1;
  if (operand === "ctor") return 5;
  if (operand === "target") return 1 + targetWidth;
  if (operand === "target-short") return 2;
  if (operand === "slots2-target-short") return 2 + 2 * operandWidth;
  if (operand === "slots2-target") return 1 + 2 * operandWidth + targetWidth;
  if (operand === "slots3") return 1 + 3 * operandWidth;
  if (operand === "slots2") return 1 + 2 * operandWidth;
  if (operand === "slots2-const-target-short") return 2 + 3 * operandWidth;
  if (operand === "slots2-const-target")
    return 1 + 3 * operandWidth + targetWidth;
  if (operand === "depth-index") return 1 + 2 * operandWidth;
  return 1 + operandWidth;
}

/**
 * 逻辑 Opcode 的编号空间大小（最大编号 + 1，包含编号空洞）。
 *
 * 物理映射以逻辑编号为数组下标，因此必须覆盖到最大编号；
 * 用 `Object.keys().length` 会在存在空洞或新增编号时漏掉尾部指令。
 */
export const OPCODE_COUNT =
  Object.keys(OPCODE_INFO).reduce((max, id) => Math.max(max, Number(id)), 0) +
  1;
