/**
 * 逻辑指令集（Logical ISA）的**语义层**：编号、名字、人读标签。
 *
 * 这里定义的是“逻辑 Opcode”，即编译器前端与反汇编器看到的稳定编号。
 * 物理 Opcode（混淆后的随机编号）在构建期由映射产生，绝不能在前端硬编码。
 *
 * 分层约定（见 `opcodes.ts`）：
 * - **数值层** `opcodes.ts`：操作数形状、编码长度、跳转位置。运行时（解码器）
 *   直接引用，**不含任何字符串**。
 * - **语义层** 本文件：名字、反汇编标签。只服务编译器与工具，
 *   绝不进入运行时包（`scripts/check-runtime-strings.mjs` 守住这条边界）。
 *
 * 名字只写一次——就是下面 `OP` 的键；`opcodeName` 据此反查，不再维护第二份
 * `name: "..."` 副本（历史上那张表有 197 条重复字符串，且整包被拖进运行时）。
 *
 * 命名约定：键用**完整的英文词**而不是缩写（`SHIFT_RIGHT_UNSIGNED` 而非 `USHR`、
 * `CMP_STRICT_EQUAL_LOCALS` 而非 `CMP_SEQ_LOCALS`），让反汇编输出自身就能说明意图；
 * 每条指令再用中文注释讲清栈效应与容易踩坑的边界。名字只在编译 / 工具侧出现，
 * 长度不进产物，所以不必为体积牺牲可读性。
 *
 * 表按语义分组排列，组内按编号升序；编号是格式契约：新增指令取末尾新编号，
 * 已移除指令保留原编号空洞（布局表对应位置为 `LAYOUT_INVALID`），不重排旧编号。
 * 全部使用方（分发表、布局表）同步更新。
 */

import {
  LAYOUT_ARGC,
  LAYOUT_CONST,
  LAYOUT_CONST2,
  LAYOUT_CONST_TARGET,
  LAYOUT_CONST_TARGET_I8,
  LAYOUT_CTOR,
  LAYOUT_NAME,
  LAYOUT_NONE,
  LAYOUT_SLOT,
  LAYOUT_SLOT_CONST,
  LAYOUT_SLOT_CONST_TARGET,
  LAYOUT_SLOT_CONST_TARGET_I8,
  LAYOUT_SLOT2,
  LAYOUT_SLOT2_CONST,
  LAYOUT_SLOT2_CONST_TARGET,
  LAYOUT_SLOT2_CONST_TARGET_I8,
  LAYOUT_SLOT2_CONST2_TARGET,
  LAYOUT_SLOT2_CONST2_TARGET_I8,
  LAYOUT_SLOT2_TARGET,
  LAYOUT_SLOT2_TARGET_I8,
  LAYOUT_SLOT3,
  LAYOUT_SLOT3_TARGET,
  LAYOUT_SLOT3_TARGET_I8,
  LAYOUT_SLOT3_CONST,
  LAYOUT_SLOT3_CONST_TARGET,
  LAYOUT_SLOT3_CONST_TARGET_I8,
  LAYOUT_SLOT4,
  LAYOUT_SLOT4_TARGET,
  LAYOUT_SLOT4_TARGET_I8,
  LAYOUT_SLOT_CONST2,
  LAYOUT_SLOT_TARGET,
  LAYOUT_SLOT_TARGET_I8,
  LAYOUT_TARGET,
  LAYOUT_TARGET_I8,
  OPCODE_COUNT,
  instructionSize,
  isOpcode,
  opcodeLayout,
} from "./opcodes.js";

export { OPCODE_COUNT, instructionSize, isOpcode, opcodeLayout };
/** 逻辑 Opcode 编号表：按语义分组、组内按编号升序；新增指令仍取末尾空闲编号。 */
export const OP = {
  // ── 栈与常量 ──
  /** 空操作：已移除，编译器不再发射。 */
  PUSH_CONST: 1,
  /** 压入 undefined。 */
  PUSH_UNDEFINED: 2,
  /** 复制栈顶：栈 [v] → [v, v]。 */
  DUP: 3,
  /** 丢弃栈顶值。 */
  POP: 4,

  // ── 局部变量与槽位 ──
  /** 读当前帧局部槽；绑定处于 TDZ 时抛 ReferenceError。 */
  LOAD_LOCAL: 5,
  /** 写当前帧局部槽；const / 命名函数表达式绑定再赋值会抛错。 */
  STORE_LOCAL: 6,
  /** 局部拷贝：栈不变，target = source（两个 u16 槽位）。 */
  COPY_LOCAL: 7,
  /** 连续读取两个局部槽位（两个 u16），一次分发压入两值。 */
  LOAD_LOCAL_PAIR: 8,
  /** 读取局部槽；未初始化 / 越界时压入 undefined（using 清理用）。 */
  LOAD_LOCAL_OPTIONAL: 9,

  // ── 绑定与词法环境（TDZ / 捕获变量） ──
  /** 读上层函数的捕获变量，操作数为「深度 + 槽位」。 */
  LOAD_UPVALUE: 10,
  /** 写上层函数的捕获变量。 */
  STORE_UPVALUE: 11,
  /** 把局部槽标记为不可变绑定（类名内部绑定）。 */
  MARK_CONSTANT_BINDING: 12,
  /** 为循环变量的绑定换一个新 Cell：实现 let/const 每轮迭代的独立绑定。 */
  REFRESH_BINDING: 13,
  /** 把绑定标记为 let/const/class（TDZ）：初始化前读写抛 ReferenceError。 */
  MARK_TEMPORAL_DEAD_ZONE: 14,
  /** 声明初始化：写入绑定并清除 TDZ；不触发“赋值到未初始化绑定”检查。 */
  INIT_BINDING: 15,
  /** 初始化命名函数表达式名称绑定：将当前函数句柄写入指定槽并标记 fnNameBinding。 */
  INIT_FUNCTION_NAME: 16,

  // ── 全局对象与全局词法声明 ──
  /** 读全局名：先查全局对象属性，再查 realm 的全局词法绑定。 */
  LOAD_GLOBAL: 17,
  /** typeof 全局名：未声明也不抛错。 */
  TYPEOF_GLOBAL: 18,
  /** 全局代码模式：把顶层 var / 函数名声明为全局对象属性（不可配置）。 */
  DECLARE_GLOBAL_VAR: 19,
  /** 全局代码模式：弹出值并写入同名全局属性（用 Reflect.set 保留普通写入语义）。 */
  SET_GLOBAL_VAR: 20,
  /** 全局代码顶层词法声明：把槽位绑定登记到 realm 的全局词法环境（操作数：名字索引 + 槽位）。 */
  DECLARE_GLOBAL_LEXICAL: 21,
  /** 解析全局名：栈 [] → [boolean]。全局属性或 realm 的全局词法绑定存在时为 true。 */
  RESOLVE_GLOBAL: 22,
  /** 弹出值写入全局名并压回：优先写全局属性，找不到属性但存在 realm 的全局词法绑定时写该绑定。 */
  SET_GLOBAL_REFERENCE: 23,

  // ── 属性、原型与对象键 ──
  /** 通用属性读取：栈 [base, key] → [value]，保留 getter 与 receiver 语义。 */
  GET_PROPERTY: 24,
  /** 通用属性写入：栈 [base, key, value] → []，严格模式写入失败抛错。 */
  SET_PROPERTY: 25,
  /** in：检查属性是否在对象或其原型链上。 */
  IN: 26,
  /** delete：删除属性，严格模式失败抛错。 */
  DELETE: 27,
  /** 读取对象的原型（[[GetPrototypeOf]]）。 */
  GET_PROTOTYPE: 28,
  /** 弹出值，按 ToPropertyKey 转成字符串 / Symbol 后压回。 */
  TO_PROPERTY_KEY: 29,
  /** 定义数据属性：栈 [recv, key, value] → []，失败（如 prototype / 冻结对象）抛 TypeError。 */
  DEFINE_FIELD: 30,
  /** 以常量键取属性：弹出对象，压入 o[key]（u16 常量索引）。 */
  GET_PROPERTY_CONST: 31,
  /** for-in 键快照：按规范枚举自身与原型链的可枚举字符串键（null/undefined 视为空）。 */
  FOR_IN_KEYS: 32,
  /** 对象字面量 `__proto__: v`：v 是对象或 null 时设置原型，否则忽略。 */
  SET_PROTOTYPE_LITERAL: 33,
  /** 弹出 [obj, key, value]，以固定数据属性描述符写入 obj。 */
  DEFINE_DATA_PROPERTY: 34,
  /** 弹出 [arr, value]，以 arr.length 为键追加元素（保留 [[Set]] 语义）。 */
  ARRAY_PUSH: 35,
  /** 对象展开：`CopyDataProperties(target={}, source, excluded)`，跳过已排除的键。 */
  COPY_DATA_PROPERTIES_EXCLUDED: 36,

  // ── 算术、位运算与类型转换 ──
  /** 加法；对字符串做拼接，其余按 ToPrimitive + 数值加法。 */
  ADD: 37,
  /** 减法（两操作数各自 ToNumeric）。 */
  SUB: 38,
  /** 乘法。 */
  MUL: 39,
  /** 除法。 */
  DIV: 40,
  /** 逻辑非：ToBoolean 后取反。 */
  NOT: 41,
  /** 一元负号：ToNumeric 后取负（BigInt 保留为 BigInt）。 */
  NEGATE: 42,
  /** 取模 %。 */
  MOD: 43,
  /** typeof：对未声明标识符返回 "undefined" 而不抛错。 */
  TYPEOF: 44,
  /** void：求值操作数后压入 undefined。 */
  VOID: 45,
  /** 栈顶值加常量池项（避免为常量单独压栈）。 */
  ADD_CONST: 46,
  /** 栈顶值减常量池项。 */
  SUB_CONST: 47,
  /** 栈顶值乘常量池项。 */
  MUL_CONST: 48,
  /** 栈顶值除常量池项。 */
  DIV_CONST: 49,
  /** 栈顶值对常量池项取模。 */
  MOD_CONST: 50,
  /** 按位与 &。 */
  BITWISE_AND: 51,
  /** 按位或 |。 */
  BITWISE_OR: 52,
  /** 按位异或 ^。 */
  BITWISE_XOR: 53,
  /** 左移 <<。 */
  SHIFT_LEFT: 54,
  /** 有符号右移 >>。 */
  SHIFT_RIGHT: 55,
  /** 无符号右移 >>>（结果按 uint32 解释）。 */
  SHIFT_RIGHT_UNSIGNED: 56,
  /** 按位取反 ~。 */
  BITWISE_NOT: 57,
  /** instanceof：检查原型链。 */
  INSTANCEOF: 58,
  /** 幂运算 **。 */
  EXP: 59,
  /** ToNumber 转换：弹出值，压入数值。 */
  TO_NUMBER: 60,
  /** ToNumeric：弹出值，BigInt 原样保留，其余按 ToNumber 转换后压回。 */
  TO_NUMERIC: 61,
  /** 数值自增：弹出 number/bigint，压回 +1（BigInt 用 1n）。 */
  INCREMENT_NUMERIC: 62,
  /** 数值自减：弹出 number/bigint，压回 -1（BigInt 用 -1n）。 */
  DECREMENT_NUMERIC: 63,

  // ── 比较与跳转 ──
  /** 严格相等 ===，不做类型转换。 */
  EQUAL_STRICT: 64,
  /** 小于 <。 */
  LESS_THAN: 65,
  /** 无条件绝对跳转。 */
  JUMP: 66,
  /** 弹出条件，为假时绝对跳转。 */
  JUMP_IF_FALSE: 67,
  /** 严格不等 !==。 */
  NOT_EQUAL_STRICT: 68,
  /** 宽松相等 ==，含类型转换。 */
  EQUAL_LOOSE: 69,
  /** 宽松不等 !=。 */
  NOT_EQUAL_LOOSE: 70,
  /** 大于 >。 */
  GREATER_THAN: 71,
  /** 小于等于 <=。 */
  LESS_EQUAL: 72,
  /** 大于等于 >=。 */
  GREATER_EQUAL: 73,
  /** 短跳转：操作数为 i8 相对偏移（相对操作数结束位置）。 */
  JUMP_SHORT: 74,
  /** 短条件跳转：弹出条件为假时按 i8 相对偏移跳转。 */
  JUMP_IF_FALSE_SHORT: 75,

  // ── 调用与函数返回 ──
  /** 函数调用：栈 [fn, thisArg, args…]，操作数为实参个数。 */
  CALL: 76,
  /**
   * 入口函数递归自调用的专化调用：栈 [callee, args…]（无接收者）。
   * callee 来自 `LOAD_ENTRY_FUNC`，未遮蔽时直接以入口函数元数据建帧。
   */
  CALL_SELF: 354,
  /** 返回：弹出栈顶作为函数结果。 */
  RETURN: 77,
  /** 抛出异常：弹出栈顶并中断当前执行。 */
  THROW: 78,
  /** 停止执行（整个程序结束）。 */
  HALT: 79,
  /**
   * 生成器 body 起点：执行到此挂起。
   *
   * 创建生成器对象时只执行参数初始化（prologue），到 body 起点停住，首次
   * `next()` 才继续。早先由帧上的 `pauseAt` 偏移与 `r.pos` 逐条比较实现，
   * 但那是主循环每一轮都要付的字段加载 + 比较；改成编译器在 prologue 末尾
   * 发射一条显式指令后，只有生成器会执行它。
   */
  PAUSE: 80,

  // ── 对象、数组与字面量构造 ──
  /** 新建普通空对象（供对象字面量填充）。 */
  NEW_OBJECT: 81,
  /** 用栈顶连续若干个值构造稠密数组。 */
  NEW_ARRAY: 82,
  /** 用捕获表与常量池中的函数体构造闭包。 */
  MAKE_CLOSURE: 83,
  /** 把剩余实参收集成数组写入局部槽。 */
  REST: 84,
  /** 读取按源码位置缓存的模板对象；未命中时压入 undefined。 */
  LOAD_TEMPLATE_CACHE: 85,
  /** 写入模板对象缓存（弹出对象后压回，便于继续使用）。 */
  STORE_TEMPLATE_CACHE: 86,
  /** 用 cooked/raw 数组构造冻结的模板对象（raw 为不可枚举/不可写/不可配置）。 */
  MAKE_TEMPLATE_OBJECT: 87,
  /** 由栈顶连续 count 个值构造稠密数组（保持原顺序）。 */
  MAKE_ARRAY: 88,
  /** 由栈顶连续 count 对 key/value 构造对象（键按 ToPropertyKey 转换）。 */
  MAKE_OBJECT: 89,
  /** 栈顶函数句柄的 name 按固定描述符设置：[fn] → [fn]。操作数为常量池索引。 */
  SET_FUNCTION_NAME: 90,

  // ── this、super 与函数元信息 ──
  /** 压入当前函数的 this。 */
  LOAD_THIS: 91,
  /** 压入当前函数的 arguments 对象。 */
  LOAD_ARGUMENTS: 92,
  /** 读取当前方法的 [[HomeObject]]，供 super 属性访问定位原型。 */
  LOAD_HOME_OBJECT: 93,
  /** 把函数句柄包装成类方法（绑定 home object 与品牌）。 */
  MAKE_METHOD: 94,
  /** 压入 new.target（构造函数调用时的实际构造器）。 */
  LOAD_NEW_TARGET: 95,
  /** super(...args)：调用父类构造器并接管返回的 this。 */
  SUPER_CALL: 96,
  /** 压入 import.meta 对象。 */
  LOAD_IMPORT_META: 97,
  /** 动态 import()：按参数加载模块并返回 Promise。 */
  DYNAMIC_IMPORT: 98,
  /** super.prop 读取：以 home object 的原型为起点，receiver 为当前 this。 */
  SUPER_GET: 99,
  /** 创建 getter / setter 访问器属性。 */
  MAKE_ACCESSOR: 100,
  /** 动态查找 [[HomeObject]]（eval / 间接调用等无法静态确定时）。 */
  LOAD_DYNAMIC_HOME_OBJECT: 101,
  /** super 属性写入：栈 [home, key, value] → []，receiver 为当前 this。 */
  SUPER_SET: 102,
  /** 派生构造器 this 未初始化检查：未初始化时抛 ReferenceError，无栈效应。 */
  SUPER_CHECK_THIS: 103,

  // ── 类、构造器与私有字段 ──
  /** 构造类：消费类名 / 父类 / 方法表等，返回构造器。 */
  MAKE_CLASS: 104,
  /** new 调用：栈 [ctor, args…]，操作数为实参个数。 */
  CONSTRUCT: 105,
  /** 构造派生类：super() 语义与基类不同，需要单独的构造入口。 */
  MAKE_DERIVED_CLASS: 106,
  /** 读私有字段：栈 [recv] → [value]，含品牌校验。 */
  GET_PRIVATE: 107,
  /** 写私有字段：栈 [recv, value] → []，含品牌校验。 */
  SET_PRIVATE: 108,
  /** 读静态私有字段（品牌在构造器本身）。 */
  GET_PRIVATE_STATIC: 109,
  /** 写静态私有字段。 */
  SET_PRIVATE_STATIC: 110,
  /** 派生构造器 super() 后写入构造结果（栈顶值），供 RETURN 返回新 this。 */
  SET_CONSTRUCT_RESULT: 111,
  /** 以数组展开实参构造父类：栈 [fn, argsArray] → [result]。 */
  CONSTRUCT_SPREAD: 112,
  /** 私有字段声明初始化：安装品牌并写入初值（栈 [recv, value] → []）。 */
  INIT_PRIVATE: 113,
  /** 弹出品牌值，附加到栈顶函数句柄的 brand 字段（类方法 / 访问器）。 */
  SET_HANDLE_BRAND: 114,
  /** 为当前 this 添加帧品牌（基类构造器入口；实例品牌初始化）。 */
  INIT_BRAND: 115,
  /** 弹出接收者并做 PrivateBrandCheck：帧品牌必须隶属于该对象，否则 TypeError。 */
  BRAND_CHECK: 116,
  /** 私有字段存在性检查（`#x in obj`）：弹出对象，压入布尔。 */
  HAS_PRIVATE: 117,
  /** 类继承检查：弹出父类值，非构造器（且非 null）抛 TypeError。 */
  CHECK_CONSTRUCTOR: 118,
  /** 静态私有字段声明初始化：给构造器安装品牌并写入静态字段初值。 */
  INIT_PRIVATE_STATIC: 119,

  // ── 迭代器与异步迭代 ──
  /** GetIterator：取 [Symbol.iterator] 并调用，压入迭代器。 */
  GET_ITERATOR: 120,
  /** IteratorStep：调用迭代器的 next()，压入结果对象。 */
  ITERATOR_STEP: 121,
  /** IteratorClose：正常完成路径上关闭未耗尽的迭代器。 */
  ITERATOR_CLOSE: 122,
  /** 因 throw 完成而关闭迭代器：忽略 return 取值/调用过程中的所有错误。 */
  ITERATOR_CLOSE_THROW: 123,
  /** 弹出同步迭代器，压入 AsyncFromSyncIterator 包装（for-await 回退路径）。 */
  ASYNC_FROM_SYNC: 124,
  /**
   * `for…of` 专用的 GetIterator：弹出可迭代对象，压入迭代器。
   *
   * 完整实现 GetIterator 的三个抛错点（方法缺失 / 不可调用 / 返回值非对象），
   * 与 `GET_ITERATOR` 的差别就在这份完整性；内建数组且 `Symbol.iterator` 未被
   * 篡改时压入内部快速迭代器，后续 `ITERATOR_NEXT_*_BRANCH` 直接按下标取值。
   */
  ITERATOR_OPEN: 125,
  // ITERATOR_NEXT: 126 (removed) —— 与紧随的 branch 合并为 ITERATOR_NEXT_BRANCH (355)

  // ── 生成器与 async ──
  /** await：挂起当前帧，Promise 兑现后带结果恢复。 */
  AWAIT: 127,
  /** yield：产出值并挂起生成器，恢复时压入下一次 next 的入参。 */
  YIELD: 128,
  /** yield*：委托给另一个迭代器。 */
  YIELD_DELEGATE: 129,

  // ── using 资源清理 ──
  /** using 声明：取得资源并登记到帧的释放列表。 */
  USING: 130,
  /** 释放 using 资源（调用 [Symbol.dispose]）。 */
  DISPOSE: 131,
  /** 检查 using 释放阶段捕获的异常：若 frame.disposeError 有值则抛出，用于 SuppressedError 合并。 */
  CHECK_DISPOSE_ERROR: 132,

  // ── 融合指令（编译器优化发射） ──
  /** 读取两个局部槽并相加压栈：栈 [] → [a + b]。 */
  ADD_LOCALS: 133,
  /** 读取两个局部槽并相减压栈：栈 [] → [a - b]。 */
  SUB_LOCALS: 134,
  /** 读取两个局部槽并相乘压栈：栈 [] → [a * b]。 */
  MUL_LOCALS: 135,
  /** 引用键规范化：栈 [base, key] → [propertyKey]。
   * 先做 base 的 null/undefined 检查（规范 GetValue 顺序），再把 key 转成 property key。
   * 供复合赋值 / 逻辑赋值 / ++ 复用同一个已转换的键，避免读写各做一次 ToPropertyKey。 */
  PREPARE_REFERENCE_KEY: 136,
  /**
   * 局部槽自增：把「读取 → ToNumeric → +1 → 写回」合成一条指令，无栈效应。
   *
   * 只用于**结果被丢弃**的 `x++` / `++x`（语句位置的更新表达式）。这是
   * `for (let i = 0; …; i++)` 的固定形状：原先要 4 条指令
   * （`LOAD_LOCAL` / `TO_NUMERIC` / `INCREMENT_NUMERIC` / `STORE_LOCAL`，8 字节），
   * 合成后 1 条指令 2 字节。
   */
  INCREMENT_LOCAL: 137,
  /** 局部槽自减，语义与 INCREMENT_LOCAL 对称。 */
  DECREMENT_LOCAL: 138,
  /**
   * 两个槽位比较 + 「为假则短跳转」。
   *
   * 布局 `[op][first][second][rel i8]`：读取两个槽位做 `first < second`，结果为
   * 假时按 i8 相对偏移跳转，为真时继续执行。由 `LOAD_LOCAL_PAIR` + `LESS_THAN` +
   * `JUMP_IF_FALSE_SHORT`（6 字节、三次分发）融合而来，融合后 4 字节、一次分发。
   *
   * 语义必须与三段展开逐项一致：两个槽位的 TDZ 检查在前（任一无初始化即抛
   * ReferenceError），比较运算符本身可能调用用户代码，最后才按结果跳转。
   * `_SHORT` 与 `JUMP_IF_FALSE_SHORT` 同义：越界时由 build() 升格为不带后缀的
   * 绝对跳转形态。其余比较运算符的同族指令见下方的 `CMP_*_LOCALS`。
   */
  CMP_LESS_THAN_LOCALS_SHORT: 139,
  CMP_LESS_THAN_LOCALS: 140,
  CMP_GREATER_THAN_LOCALS_SHORT: 141,
  CMP_GREATER_THAN_LOCALS: 142,
  CMP_LESS_EQUAL_LOCALS_SHORT: 143,
  CMP_LESS_EQUAL_LOCALS: 144,
  CMP_GREATER_EQUAL_LOCALS_SHORT: 145,
  CMP_GREATER_EQUAL_LOCALS: 146,
  CMP_STRICT_EQUAL_LOCALS_SHORT: 147,
  CMP_STRICT_EQUAL_LOCALS: 148,
  CMP_STRICT_NOT_EQUAL_LOCALS_SHORT: 149,
  CMP_STRICT_NOT_EQUAL_LOCALS: 150,
  CMP_LOOSE_EQUAL_LOCALS_SHORT: 151,
  CMP_LOOSE_EQUAL_LOCALS: 152,
  CMP_LOOSE_NOT_EQUAL_LOCALS_SHORT: 153,
  CMP_LOOSE_NOT_EQUAL_LOCALS: 154,
  /** 读取两个局部槽并相除压栈：栈 [] → [a / b]。 */
  DIV_LOCALS: 155,
  /** 读取两个局部槽并取模压栈：栈 [] → [a % b]。 */
  MOD_LOCALS: 156,
  // ── 算术累加指令 —— 已移除 ──
  // 算术复合赋值（`s += i` 等）已改用 *LocalToAccAndStore / *ConstToAccAndStore
  // 超级指令；位运算复合赋值仍走下方的 BIT_*_ACCUMULATE_LOCAL 族。保留编号
  // 空间不重排，避免牵连后续 opcode 编号。
  // ADD_ACCUMULATE_LOCAL: 157 (removed)
  // SUB_ACCUMULATE_LOCAL: 158 (removed)
  // MUL_ACCUMULATE_LOCAL: 159 (removed)
  // DIV_ACCUMULATE_LOCAL: 160 (removed)
  // MOD_ACCUMULATE_LOCAL: 161 (removed)
  // ADD_CONST_ACCUMULATE_LOCAL: 162 (removed)
  // SUB_CONST_ACCUMULATE_LOCAL: 163 (removed)
  // MUL_CONST_ACCUMULATE_LOCAL: 164 (removed)
  // DIV_CONST_ACCUMULATE_LOCAL: 165 (removed)
  // MOD_CONST_ACCUMULATE_LOCAL: 166 (removed)
  /**
   * 从局部槽位读常量键属性：`[op][slot][constIndex]`，压入属性值。
   *
   * 由 `LOAD_LOCAL slot; GET_PROPERTY_CONST key` 融合而来（`obj.a` 的固定形状）。
   * 操作数与 `*_ACCUMULATE_LOCAL` 同为 slot + u16 常量索引；运行时顺序照搬展开：
   * 读槽（TDZ）→ null/undefined 检查 → 私有 mangled 成员校验 → Reflect.get。
   */
  GET_PROPERTY_LOCAL_CONST: 167,
  /**
   * 索引元素累加：`[op][target][base][index]`，把
   * `LOAD_LOCAL_PAIR s arr; LOAD_LOCAL i; GET_PROPERTY; BINARY op; STORE_LOCAL s`
   * 合成一条。运行时顺序照搬展开形态：读三槽（TDZ）→ 属性读取（含 getter /
   * 私有校验）→ 计算 → target 检查 → 写回。
   */
  ADD_ACCUMULATE_LOCAL_INDEX: 168,
  SUB_ACCUMULATE_LOCAL_INDEX: 169,
  MUL_ACCUMULATE_LOCAL_INDEX: 170,
  DIV_ACCUMULATE_LOCAL_INDEX: 171,
  MOD_ACCUMULATE_LOCAL_INDEX: 172,
  /**
   * 槽位与槽位常量键属性比较 + 为假短跳转：
   * `[op][first][second][keyIndex][rel i8]`。
   * 由 `LOAD_LOCAL_PAIR; GET_PROPERTY_CONST; BINARY; JUMP_IF_FALSE` 融合而来。
   */
  CMP_LESS_THAN_LOCAL_PROP_SHORT: 173,
  CMP_LESS_THAN_LOCAL_PROP: 174,
  CMP_GREATER_THAN_LOCAL_PROP_SHORT: 175,
  CMP_GREATER_THAN_LOCAL_PROP: 176,
  CMP_LESS_EQUAL_LOCAL_PROP_SHORT: 177,
  CMP_LESS_EQUAL_LOCAL_PROP: 178,
  CMP_GREATER_EQUAL_LOCAL_PROP_SHORT: 179,
  CMP_GREATER_EQUAL_LOCAL_PROP: 180,
  CMP_STRICT_EQUAL_LOCAL_PROP_SHORT: 181,
  CMP_STRICT_EQUAL_LOCAL_PROP: 182,
  CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT: 183,
  CMP_STRICT_NOT_EQUAL_LOCAL_PROP: 184,
  CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT: 185,
  CMP_LOOSE_EQUAL_LOCAL_PROP: 186,
  CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT: 187,
  CMP_LOOSE_NOT_EQUAL_LOCAL_PROP: 188,
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 比较，为真则跳转（继续循环）。
   *
   * `for (let i = 0; i < arr.length; i++)` 的回边原本是 inc-local + jump +
   * cmp-local-prop-const 两次分发，合并后每轮少一次分发。语义与展开形态一致
   * （先自增并做 TDZ / 常量检查，再读属性比较），操作数形状与 cmp-*-local-prop 相同。
   */
  INC_CMP_LESS_THAN_LOCAL_PROP_SHORT: 189,
  INC_CMP_LESS_THAN_LOCAL_PROP: 190,
  INC_CMP_LESS_EQUAL_LOCAL_PROP_SHORT: 191,
  INC_CMP_LESS_EQUAL_LOCAL_PROP: 192,
  /** 回边融合的本地比较版（循环上界是槽位而不是属性）。 */
  INC_CMP_LESS_THAN_LOCALS_SHORT: 193,
  INC_CMP_LESS_THAN_LOCALS: 194,
  INC_CMP_LESS_EQUAL_LOCALS_SHORT: 195,
  INC_CMP_LESS_EQUAL_LOCALS: 196,
  /**
   * 回边融合：`slot += 1` 后与另一个槽位做 `>` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_GREATER_THAN_LOCALS_SHORT: 224,
  INC_CMP_GREATER_THAN_LOCALS: 225,
  /**
   * 回边融合：`slot += 1` 后与另一个槽位做 `>=` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_GREATER_EQUAL_LOCALS_SHORT: 226,
  INC_CMP_GREATER_EQUAL_LOCALS: 227,
  /**
   * 回边融合：`slot += 1` 后与另一个槽位做 `===` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_STRICT_EQUAL_LOCALS_SHORT: 228,
  INC_CMP_STRICT_EQUAL_LOCALS: 229,
  /**
   * 回边融合：`slot += 1` 后与另一个槽位做 `!==` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_STRICT_NOT_EQUAL_LOCALS_SHORT: 230,
  INC_CMP_STRICT_NOT_EQUAL_LOCALS: 231,
  /**
   * 回边融合：`slot += 1` 后与另一个槽位做 `==` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_LOOSE_EQUAL_LOCALS_SHORT: 232,
  INC_CMP_LOOSE_EQUAL_LOCALS: 233,
  /**
   * 回边融合：`slot += 1` 后与另一个槽位做 `!=` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_LOOSE_NOT_EQUAL_LOCALS_SHORT: 234,
  INC_CMP_LOOSE_NOT_EQUAL_LOCALS: 235,
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 做 `>` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_GREATER_THAN_LOCAL_PROP_SHORT: 236,
  INC_CMP_GREATER_THAN_LOCAL_PROP: 237,
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 做 `>=` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_GREATER_EQUAL_LOCAL_PROP_SHORT: 238,
  INC_CMP_GREATER_EQUAL_LOCAL_PROP: 239,
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 做 `===` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_STRICT_EQUAL_LOCAL_PROP_SHORT: 240,
  INC_CMP_STRICT_EQUAL_LOCAL_PROP: 241,
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 做 `!==` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT: 242,
  INC_CMP_STRICT_NOT_EQUAL_LOCAL_PROP: 243,
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 做 `==` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT: 244,
  INC_CMP_LOOSE_EQUAL_LOCAL_PROP: 245,
  /**
   * 回边融合：`slot += 1` 后与 `second[key]` 做 `!=` 比较，为真则跳转（继续循环）。
   */
  INC_CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT: 246,
  INC_CMP_LOOSE_NOT_EQUAL_LOCAL_PROP: 247,
  /**
   * 上值复合赋值（减）：`[op][depth][binding][local]`，把
   * `LOAD_UPVALUE d b; LOAD_LOCAL v; BINARY -; STORE_UPVALUE d b` 合成一条。
   */
  SUB_ACCUMULATE_UPVALUE_LOCAL: 248,
  /**
   * 上值复合赋值（乘）：`[op][depth][binding][local]`。
   */
  MUL_ACCUMULATE_UPVALUE_LOCAL: 249,
  /**
   * 上值复合赋值（除）：`[op][depth][binding][local]`。
   */
  DIV_ACCUMULATE_UPVALUE_LOCAL: 250,
  /**
   * 上值复合赋值（模）：`[op][depth][binding][local]`。
   */
  MOD_ACCUMULATE_UPVALUE_LOCAL: 251,
  /**
   * 上值间复合赋值（减）：`[op][depth][binding][source]`，两个上值同一深度。
   */
  SUB_ACCUMULATE_UPVALUE_UPVALUE: 252,
  /**
   * 上值间复合赋值（乘）：`[op][depth][binding][source]`。
   */
  MUL_ACCUMULATE_UPVALUE_UPVALUE: 253,
  /**
   * 上值间复合赋值（除）：`[op][depth][binding][source]`。
   */
  DIV_ACCUMULATE_UPVALUE_UPVALUE: 254,
  /**
   * 上值间复合赋值（模）：`[op][depth][binding][source]`。
   */
  MOD_ACCUMULATE_UPVALUE_UPVALUE: 255,
  /**
   * 索引元素累加乘法：`[op][target][first][second]`，把
   * `LOAD_LOCAL_PAIR t f; LOAD_LOCAL s; BINARY *; BINARY +; STORE_LOCAL t`
   * 合成一条。即 `t = t + f * s`（matMul 等内环的固定形状）。
   *
   * 运行时顺序照搬展开：读三槽（TDZ）→ 计算 first * second（可能触发
   * 用户 valueOf）→ target + 结果 → target 的 constant / fnNameBinding / tdz
   * 检查 → 写回。
   */
  ADD_ACCUMULATE_MUL_LOCAL: 197,
  /**
   * 删除全局名（`delete name`，未解析名）：[] → [boolean]。
   *
   * 按 ResolveBinding 语义：命中全局词法绑定（本 realm 顶层 `let` / `const` /
   * `class`，或宿主脚本声明的顶层词法绑定）时引用基是环境记录，[[Delete]] 返回
   * false；否则对全局对象做属性删除，返回删除结果。
   */
  DELETE_GLOBAL: 198,
  /**
   * 上值累加：`[op][depth][binding][local]`，把
   * `LOAD_UPVALUE d b; LOAD_LOCAL v; BINARY +; STORE_UPVALUE d b`
   * 合成一条。即捕获变量 `b = b + v`（闭包内 `local += x` 的固定形状）。
   *
   * 运行时顺序照搬展开：读上值与局部槽（TDZ 检查）→ 加法（可能触发
   * 用户 valueOf）→ 上值的 constant / fnNameBinding / tdz 检查 → 写回。
   */
  ADD_ACCUMULATE_UPVALUE_LOCAL: 199,
  /**
   * 上值间累加：`[op][depth][binding][source]`，把
   * `LOAD_UPVALUE d b; LOAD_UPVALUE d s; BINARY +; STORE_UPVALUE d b`
   * 合成一条。两个上值须在同一深度（常见形态），不同深度不融合。
   * 即捕获变量 `b = b + s`（闭包内 `total += local` 的固定形状）。
   *
   * 运行时顺序照搬展开：读两个上值（TDZ）→ 加法（可能触发 valueOf）
   * → target 的 constant / fnNameBinding / tdz 检查 → 写回。
   */
  ADD_ACCUMULATE_UPVALUE_UPVALUE: 200,
  /**
   * 位运算复合赋值累加族：`[op][first][second]`，把
   * `LOAD_LOCAL_PAIR first second; BINARY bitop; STORE_LOCAL first` 合成一条。
   * 与 `*_ACCUMULATE_LOCAL` 同形状，仅运算符是位运算（JS 原生位运算含 BigInt
   * 语义，与展开的 BINARY 逐位等价）。
   */
  BIT_AND_ACCUMULATE_LOCAL: 201,
  BIT_OR_ACCUMULATE_LOCAL: 202,
  BIT_XOR_ACCUMULATE_LOCAL: 203,
  SHIFT_LEFT_ACCUMULATE_LOCAL: 204,
  SHIFT_RIGHT_ACCUMULATE_LOCAL: 205,
  SHIFT_RIGHT_UNSIGNED_ACCUMULATE_LOCAL: 206,
  /**
   * 位运算常量累加族：`[op][slot][constIndex]`，把
   * `LOAD_LOCAL slot; BINARY_CONST bitop k; STORE_LOCAL slot` 合成一条。
   * 右操作数是常量池项（`x <<= 1` 等），与 `*_CONST_ACCUMULATE_LOCAL` 同形状。
   */
  BIT_AND_CONST_ACCUMULATE_LOCAL: 207,
  BIT_OR_CONST_ACCUMULATE_LOCAL: 208,
  BIT_XOR_CONST_ACCUMULATE_LOCAL: 209,
  SHIFT_LEFT_CONST_ACCUMULATE_LOCAL: 210,
  SHIFT_RIGHT_CONST_ACCUMULATE_LOCAL: 211,
  SHIFT_RIGHT_UNSIGNED_CONST_ACCUMULATE_LOCAL: 212,
  // 旧版对象属性复合赋值（213–222）已移除 —— 由 PROP_ACCUM_* (426–435) 取代，
  // 后者使用完整 SET_PROPERTY 写回语义并覆盖任意键形态。保留编号空洞不重排。
  // GET_PROP_ACCUMULATE_CONST: 213 (removed)
  // GET_PROP_ACCUMULATE_LOCAL: 214 (removed)
  // SUB_PROP_ACCUMULATE_CONST: 215 (removed)
  // SUB_PROP_ACCUMULATE_LOCAL: 216 (removed)
  // MUL_PROP_ACCUMULATE_CONST: 217 (removed)
  // MUL_PROP_ACCUMULATE_LOCAL: 218 (removed)
  // DIV_PROP_ACCUMULATE_CONST: 219 (removed)
  // DIV_PROP_ACCUMULATE_LOCAL: 220 (removed)
  // MOD_PROP_ACCUMULATE_CONST: 221 (removed)
  // MOD_PROP_ACCUMULATE_LOCAL: 222 (removed)
  /**
   * 动态键属性读取：`obj[key]`，无栈效应变化（压入属性值）。
   *
   * 由 `LOAD_LOCAL obj_slot; LOAD_LOCAL key_slot; GET_PROPERTY` 融合而来。
   * 运行时顺序照搬展开：读对象槽与键槽（TDZ）→ 属性读取（含 null 检查 /
   * 私有 mangled 成员校验 → Reflect.get）。与 GET_PROPERTY 的差别是操作数
   * 为两个槽位而非栈，少一次分发且中间值不入栈。
   */
  GET_PROPERTY_LOCAL_DYNAMIC: 223,
  // STORE_CONST_LOCAL: 256 (removed) —— 局部常量赋值改用 LOAD_CONST_TO_ACC_AND_STORE (279)
  /**
   * 从局部槽位读常量键属性并写入局部槽：`[op][slot][constIndex]`，把
   * `obj[key]` 的值写入 `slot`。
   *
   * 由 `get-property-const k; store-local a` 融合而来（`const x = obj.prop` 的固定形状）。
   * 展开形态是 GET_PROPERTY_CONST(4B) + STORE_LOCAL(3B) = 7B 两次分发，融合后 4B 一次分发。
   *
   * 运行时顺序与展开一致：读对象槽（TDZ）→ 读常量键 → 属性读取 → 检查目标槽的 constant / fnNameBinding / tdz → 写回。
   */
  GET_PROPERTY_CONST_LOCAL: 257,
  /**
   * 从局部槽位读常量键属性并写入另一个局部槽：`[op][slot][slot][constIndex]`，把
   * `obj[key]` 的值写入目标槽。
   *
   * 由 `load-local obj; get-property-const k; store-local a` 融合而来（`const x = obj.prop` 的局部接收者形状）。
   * 展开形态是 LOAD_LOCAL(3B) + GET_PROPERTY_CONST(4B) + STORE_LOCAL(3B) = 10B 三次分发，融合后 6B 一次分发。
   *
   * 运行时顺序与展开一致：读对象槽（TDZ）→ 读常量键 → 属性读取 → 检查目标槽的 constant / fnNameBinding / tdz → 写回。
   */
  GET_PROPERTY_LOCAL_CONST_STORE: 258,
  /**
   * 槽位与常量比较 + 「为假则短跳转」：`[op][slot][constIndex][rel i8]`。
   *
   * 由 `load-local a; push-const k; binary <` + `branch` 融合而来（`if (n < 10)`
   * 这类「局部变量 vs 常量」的条件）。展开形态是 LOAD_LOCAL + PUSH_CONST +
   * 比较 + JUMP_IF_FALSE_SHORT 四次分发，融合后一次分发。读取顺序照搬展开：
   * 读槽（TDZ 检查）→ 取常量 → 比较（可能触发用户 valueOf）→ 为假跳转。
   *
   * 目前只覆盖 `<` 与 `<=`（S 级热点形态）；越界时由 build() 升格为不带后缀的
   * 绝对跳转形态。
   */
  CMP_LESS_THAN_LOCAL_CONST_SHORT: 259,
  CMP_LESS_THAN_LOCAL_CONST: 260,
  CMP_LESS_EQUAL_LOCAL_CONST_SHORT: 261,
  CMP_LESS_EQUAL_LOCAL_CONST: 262,
  // ── 累加器（Acc）指令 —— 已移除 ──
  // 以下指令已移除，编译器不再发射，改用 *LocalToAccAndStore / *ConstToAccAndStore
  // 超级指令替代。保留编号空间不重排，避免牵连后续 opcode 编号。
  // LOAD_CONST_TO_ACC: 263 (removed)
  // LOAD_LOCAL_TO_ACC: 264 (removed)
  // STORE_ACC_TO_LOCAL: 265 (removed)
  // ADD_TO_ACC_CONST: 266 (removed)
  // ADD_TO_ACC_LOCAL: 267 (removed)
  // SUB_TO_ACC_CONST: 268 (removed)
  // SUB_TO_ACC_LOCAL: 269 (removed)
  // MUL_TO_ACC_CONST: 270 (removed)
  // MUL_TO_ACC_LOCAL: 271 (removed)
  // DIV_TO_ACC_CONST: 272 (removed)
  // DIV_TO_ACC_LOCAL: 273 (removed)
  // MOD_TO_ACC_CONST: 274 (removed)
  // MOD_TO_ACC_LOCAL: 275 (removed)
  // PUSH_ACC: 276 (removed)
  // POP_TO_ACC: 277 (removed)
  // RETURN_ACC: 278 (removed)
  // ── 超级指令（Super-instructions / Macro-opcodes） ──
  // 将高频指令序列合并为单条指令，减少 switch 分发开销。每条超级指令都
  // 对应编译器中出现频率最高的指令序列，合并后省去中间状态的保存与
  // 额外的一次 switch 分发。字节长度与原序列一致，不增加产物体积。
  /**
   * 超级指令：`acc = constants[k]; local[slot] = acc`。
   *
   * 将多条基础指令合并为单条超级指令（`store-const-local` 的固定形状），省去多次分发。
   * 操作数：u16 槽位 + u16 常量池下标。
   */
  LOAD_CONST_TO_ACC_AND_STORE: 279,
  /**
   * 超级指令：`acc = local[a]; acc OP= local[b]; local[a] = acc`。
   *
   * 将多条基础指令合并为单条超级指令（`accum-local` 的固定形状），省去多次分发。
   * 操作数：u16 槽位 a + u16 槽位 b。
   */
  ADD_LOCAL_TO_ACC_AND_STORE: 280,
  SUB_LOCAL_TO_ACC_AND_STORE: 281,
  MUL_LOCAL_TO_ACC_AND_STORE: 282,
  DIV_LOCAL_TO_ACC_AND_STORE: 283,
  MOD_LOCAL_TO_ACC_AND_STORE: 284,
  /**
   * 超级指令：`acc = local[slot]; acc OP= constants[k]; local[slot] = acc`。
   *
   * 将多条基础指令合并为单条超级指令（`accum-const-local` 的固定形状），省去多次分发。
   * 操作数：u16 槽位 + u16 常量池下标。
   */
  ADD_CONST_TO_ACC_AND_STORE: 285,
  SUB_CONST_TO_ACC_AND_STORE: 286,
  MUL_CONST_TO_ACC_AND_STORE: 287,
  DIV_CONST_TO_ACC_AND_STORE: 288,
  MOD_CONST_TO_ACC_AND_STORE: 289,
  // ── 返回与局部+常量超级指令 ──
  // 函数返回与局部变量运算是最高频的模式，合并为单条指令可显著减少分发。
  /**
   * 超级指令：直接返回常量池项，等价于 `PUSH_CONST k; RETURN`。
   *
   * 操作数：u16 常量池下标。
   */
  RETURN_CONST: 290,
  /**
   * 超级指令：直接返回局部槽位，等价于 `LOAD_LOCAL slot; RETURN`。
   *
   * 操作数：u16 槽位。
   */
  RETURN_LOCAL: 291,
  /**
   * 超级指令：`push local[slot] + constants[k]` 到栈，等价于 `LOAD_LOCAL slot; ADD_CONST k`。
   *
   * 结果压栈，供后续指令（如 RETURN、CALL、二元运算）使用。
   * 操作数：u16 槽位 + u16 常量池下标。
   */
  LOAD_LOCAL_ADD_CONST: 292,
  /**
   * 超级指令：`push local[slot] - constants[k]` 到栈，等价于 `LOAD_LOCAL slot; SUB_CONST k`。
   *
   * 操作数：u16 槽位 + u16 常量池下标。
   */
  LOAD_LOCAL_SUB_CONST: 293,
  /**
   * 超级指令：`push local[slot] * constants[k]` 到栈，等价于 `LOAD_LOCAL slot; MUL_CONST k`。
   *
   * 操作数：u16 槽位 + u16 常量池下标。
   */
  LOAD_LOCAL_MUL_CONST: 294,
  /**
   * 超级指令：`push local[slot] / constants[k]` 到栈，等价于 `LOAD_LOCAL slot; DIV_CONST k`。
   *
   * 操作数：u16 槽位 + u16 常量池下标。
   */
  LOAD_LOCAL_DIV_CONST: 295,
  /**
   * 超级指令：`push local[slot] % constants[k]` 到栈，等价于 `LOAD_LOCAL slot; MOD_CONST k`。
   *
   * 操作数：u16 槽位 + u16 常量池下标。
   */
  LOAD_LOCAL_MOD_CONST: 296,
  /**
   * 超级指令：`local[b] = local[a]`，等价于 `LOAD_LOCAL a; STORE_LOCAL b`。
   *
   * 值经 acc 中转，不改栈。
   * 操作数：u16 槽位 a + u16 槽位 b。
   */
  COPY_LOCAL_TO_ACC_AND_STORE: 297,
  /**
   * 由属性键推导函数名并设置到栈顶函数句柄：[fn] → [fn]。
   *
   * 操作数：键所在槽位 + 前缀码（0 无 / 1 `get ` / 2 `set `）。替代编译器展开的
   * `String(key)` / `key.description` 分支与 `Object.getOwnPropertyDescriptor`
   * 反射调用，名称推导与写入都由运行时内建一次完成。
   */
  SET_FUNCTION_NAME_KEY: 298,
  /**
   * 对象展开：栈 [target, source] → []，把 source 的自有可枚举属性按
   * CreateDataProperty 写入 target（含 Symbol 键，保持规范键顺序）。
   */
  COPY_DATA_PROPERTIES_TO: 299,
  // SPREAD_NEXT: 300 (removed) —— 数组展开改用 SPREAD_TO_ARRAY (314) / SPREAD_APPEND (315)
  /**
   * 新建空裸数组（原型链截断）：展开构造阶段使用，元素写入不会触发
   * Array.prototype / Object.prototype 上的数字属性。
   */
  NEW_BARE_ARRAY: 301,
  /** 把栈顶裸数组的原型恢复为 Array.prototype：[arr] → [arr]。 */
  FINALIZE_ARRAY: 302,
  /**
   * 声明初始化融合：`local[slot] = constants[k]` 并标为已初始化，不经过操作数栈。
   * 等价于 `PUSH_CONST k; INIT_BINDING slot`，但少了两次分发。
   */
  INIT_CONST_BINDING: 303,
  /**
   * 声明初始化融合：先读取源槽（受 TDZ 检查），再写入目标槽并标为已初始化。
   * 等价于 `LOAD_LOCAL source; INIT_BINDING target`，不经过操作数栈。
   */
  INIT_LOCAL_BINDING: 304,
  /**
   * 声明初始化融合：`local[slot] = undefined` 并标为已初始化，不经过操作数栈。
   * 等价于 `PUSH_UNDEFINED; INIT_BINDING slot`。
   */
  INIT_UNDEFINED_BINDING: 305,
  /**
   * 空值合并选择：栈 [left, right] → [left ?? right]。
   * 供两侧均为无副作用读取（参数槽 / 字面量）的 `??` 使用，省掉分支块。
   */
  NULLISH_SELECT: 306,
  /** 栈顶位与常量：`x & constants[k]`（栈顶替换，不弹栈）。 */
  BITWISE_AND_CONST: 307,
  /** 栈顶位或常量：`x | constants[k]`。 */
  BITWISE_OR_CONST: 308,
  /** 栈顶位异或常量：`x ^ constants[k]`。 */
  BITWISE_XOR_CONST: 309,
  /** 栈顶左移常量：`x << constants[k]`。 */
  SHIFT_LEFT_CONST: 310,
  /** 栈顶有符号右移常量：`x >> constants[k]`。 */
  SHIFT_RIGHT_CONST: 311,
  /** 栈顶无符号右移常量：`x >>> constants[k]`。 */
  SHIFT_RIGHT_UNSIGNED_CONST: 312,
  /**
   * 按计算键创建方法句柄：栈 [home] → [method]。
   * 操作数为 functionId、键槽位、前缀码（0 普通 / 1 get / 2 set），创建时
   * 直接写入最终 name，省去 MAKE_METHOD 后再改名的开销。
   */
  MAKE_NAMED_METHOD: 313,
  /**
   * 原生展开为普通数组：栈 [iterable] → [array]。
   * 直接调用宿主展开语法，保留自定义迭代器、空洞与异常关闭语义。
   */
  SPREAD_TO_ARRAY: 314,
  /** 展开并追加到裸数组：栈 [target, iterable] → []，不分配中间数组。 */
  SPREAD_APPEND: 315,
  /**
   * 单属性计算键方法字面量：栈 [key, home] → [object]。
   * 操作数为 functionId，按键推导最终方法名并创建 `{ [key]: method }`。
   */
  MAKE_OBJECT_METHOD: 316,

  // ── 无保护变体（编译期静态证明后替换受保护指令，运行时无需检查 Cell 标志） ──
  // 只会在 constFree + tdzFree 函数中出现；语义与对应基础指令一致，操作数形状相同。
  /** LOAD_LOCAL 的无保护变体：跳过 TDZ 检查。 */
  PLAIN_LOAD_LOCAL: 317,
  /** STORE_LOCAL 的无保护变体：跳过 const / 命名函数表达式 / TDZ 检查。 */
  PLAIN_STORE_LOCAL: 318,
  /** COPY_LOCAL 的无保护变体。 */
  PLAIN_COPY_LOCAL: 319,
  /** LOAD_LOCAL_PAIR 的无保护变体。 */
  PLAIN_LOAD_LOCAL_PAIR: 320,
  /** GET_PROPERTY_LOCAL_CONST 的无保护变体。 */
  PLAIN_GET_PROPERTY_LOCAL_CONST: 321,
  /** GET_PROPERTY_CONST_LOCAL 的无保护变体。 */
  PLAIN_GET_PROPERTY_CONST_LOCAL: 322,
  /** GET_PROPERTY_LOCAL_CONST_STORE 的无保护变体。 */
  PLAIN_GET_PROPERTY_LOCAL_CONST_STORE: 323,
  /** LOAD_CONST_TO_ACC_AND_STORE 的无保护变体。 */
  PLAIN_LOAD_CONST_TO_ACC_AND_STORE: 324,
  /** INIT_LOCAL_BINDING 的无保护变体。 */
  PLAIN_INIT_LOCAL_BINDING: 325,
  /** CMP_LESS_THAN_LOCAL_CONST_SHORT 的无保护变体。 */
  PLAIN_CMP_LESS_THAN_LOCAL_CONST_SHORT: 326,
  /** CMP_LESS_EQUAL_LOCAL_CONST_SHORT 的无保护变体。 */
  PLAIN_CMP_LESS_EQUAL_LOCAL_CONST_SHORT: 327,
  /**
   * 槽位与常量比较 + 「为假短跳转」：`slot > 常量` 为假时相对跳转。
   *
   * 与 CMP_LESS_THAN_LOCAL_CONST_SHORT 同形，但比较方向不能靠取反 `<=`
   * 得到（NaN 等情形下 `!(x <= c)` 与 `x > c` 不等价），因此单独成指令。
   */
  CMP_GREATER_THAN_LOCAL_CONST_SHORT: 328,
  /** 槽位与常量比较 + 「为假绝对跳转」：`slot > 常量`。 */
  CMP_GREATER_THAN_LOCAL_CONST: 329,
  /** 槽位与常量比较 + 「为假短跳转」：`slot >= 常量`。 */
  CMP_GREATER_EQUAL_LOCAL_CONST_SHORT: 330,
  /** 槽位与常量比较 + 「为假绝对跳转」：`slot >= 常量`。 */
  CMP_GREATER_EQUAL_LOCAL_CONST: 331,
  /** CMP_GREATER_THAN_LOCAL_CONST_SHORT 的无保护变体。 */
  PLAIN_CMP_GREATER_THAN_LOCAL_CONST_SHORT: 332,
  /** CMP_GREATER_EQUAL_LOCAL_CONST_SHORT 的无保护变体。 */
  PLAIN_CMP_GREATER_EQUAL_LOCAL_CONST_SHORT: 333,
  /**
   * 位运算链：执行常量池中由编译期编排好的位运算计划。
   *
   * 操作数为计划字符串的常量下标；计划把连续的 `load-local` / `push-const` /
   * 位运算 / `store-local` 语句编成紧凑微操作，运行时一次分发后在小循环里
   * 完成全部运算。读槽的 TDZ、写槽的 const / NFE / TDZ 检查与逐指令执行同序。
   */
  BITWISE_CHAIN: 334,
  // ── 类成员安装（属性键与描述符属性为编译期常量，经特性处理器表分发）──
  /**
   * 安装类方法：栈 [target, key, value] → []。
   *
   * 以不可枚举 / 可写 / 可配置的数据属性定义到 target 上；语义等价于
   * 构造描述符对象后调用 `Object.defineProperty`，但不再依赖全局 `Object`。
   */
  DEFINE_CLASS_METHOD: 335,
  /** 安装类 getter 访问器：栈 [target, key, value] → []，不可枚举 / 可配置。 */
  DEFINE_CLASS_GETTER: 336,
  /** 安装类 setter 访问器：栈 [target, key, value] → []，不可枚举 / 可配置。 */
  DEFINE_CLASS_SETTER: 337,
  /**
   * 预置原型 constructor 占位：栈 [target] → []。
   *
   * 写入不可枚举 / 可写 / 可配置的 `constructor: undefined`，固定原生 class
   * 原型上 constructor 最先创建的属性顺序；随后由类句柄覆盖其值。
   */
  DEFINE_CLASS_CONSTRUCTOR: 338,
  // ── 类构造（无私有名子树的类可跳过品牌登记）──
  /**
   * 与 MAKE_CLASS 同形，但类子树无私有名 / super / 动态计算键，运行时跳过
   * 实例品牌（WeakMap）安装与类私有名作用域登记。
   */
  MAKE_CLASS_NO_BRAND: 339,
  /** 与 MAKE_DERIVED_CLASS 同形，但跳过品牌安装与私有名作用域登记。 */
  MAKE_DERIVED_CLASS_NO_BRAND: 340,
  /**
   * `for-of` 循环入口的一次性快/慢分支判据：读迭代器槽，压入是否为内建数组
   * 快速迭代器；循环体据此进入专用路径，不再每轮判 `isFastIterator`。
   */
  ITERATOR_IS_FAST: 342,
  // ITERATOR_NEXT_UNCHECKED: 341 (removed) —— 合并为 ITERATOR_NEXT_UNCHECKED_BRANCH (356)
  // ITERATOR_NEXT_FAST: 343 (removed) —— 合并为 ITERATOR_NEXT_FAST_BRANCH (357)
  // ITERATOR_NEXT_SLOW: 344 (removed) —— 合并为 ITERATOR_NEXT_SLOW_BRANCH (358)
  /**
   * `for…of` 迭代步 + 循环退出分支融合：`[op][iterator][next][target]`。
   *
   * 由 `ITERATOR_NEXT` + `JUMP_IF_FALSE`（比较 done 后跳到循环体）融合而来，
   * 一次分发完成「取下一步 + 判断结束 + 跳转」。语义对照展开形态：
   * - 迭代未结束：压入 value，跳到 target（循环体入口，消费 value）；
   * - 迭代结束：压入 undefined，落空继续（done 路径弹出 value 后离开循环）。
   * 结束路径多出的占位值保持两条路径栈深一致，与原 `iterator-next; branch`
   * 的净栈效应相同。done 为真时不读 `value`，next 只读一次，求值顺序不变。
   */
  ITERATOR_NEXT_BRANCH: 355,
  /**
   * 与 ITERATOR_NEXT_BRANCH 同形，但编译期已证明迭代器与 next 两个临时槽在
   * 循环前初始化且循环内不再改写，运行时直接读 `cell.value`，跳过 TDZ 检查。
   */
  ITERATOR_NEXT_UNCHECKED_BRANCH: 356,
  /**
   * `for-of` 快路径迭代步 + 分支：`[op][iterator][target]`。
   * 只读迭代器槽，直接按下标取值；未结束时压入 value 并跳到 target。
   * 仅在 ITERATOR_IS_FAST 为真时发射，且槽位已由编译期证明初始化。
   */
  ITERATOR_NEXT_FAST_BRANCH: 357,
  /**
   * `for-of` 慢路径迭代步 + 分支：`[op][iterator][next][target]`。
   * 直接调用缓存的 next；未结束时压入 value 并跳到 target，省去每轮
   * `isFastIterator` 检查。仅在 ITERATOR_IS_FAST 为假时发射。
   */
  ITERATOR_NEXT_SLOW_BRANCH: 358,
  /**
   * 数组 `for-of` 下标访问守卫：`[op][arrSlot]` → 压入 boolean。
   *
   * 一次判定 `Array.isArray(arr) && arr[Symbol.iterator] === 内建数组迭代器`，
   * 取代连续 11 条基础指令；用模块加载时定型的迭代器引用守卫，原型被篡改
   * 时会正确回退迭代协议，与 `isUntamperedArrayIterator` 同口径。
   */
  CHECK_ARRAY_ITERABLE: 359,
  /**
   * 数组 `for-of` 下标访问迭代步 + 分支：`[op][arrSlot][indexSlot][target]`。
   *
   * 每轮读取 `arr.length`（与原生数组迭代器的 LengthOfArrayLike 一致，循环体
   * 改动数组长度时语义正确）：`i < len` 时读 `arr[i]`、自增 `i`、压入元素并
   * 跳到 target；否则压入 undefined 占位落空（与快路径栈深一致）。
   * arrSlot 与 indexSlot 由编译期证明已初始化且循环内不改写。
   */
  ARRAY_INDEX_STEP_BRANCH: 360,
  /** 平坦帧无保护自增：裸值数组直接 toNumeric + 1 写回。 */
  PLAIN_INCREMENT_LOCAL: 345,
  /** 平坦帧无保护自减：裸值数组直接 toNumeric - 1 写回。 */
  PLAIN_DECREMENT_LOCAL: 346,
  /**
   * 编译期折叠 `[...[a, b, c]]`：由栈顶 count 个元素建数组，若内建数组迭代器
   * 未篡改则直接作为展开结果，否则回退宿主原生展开。
   */
  SPREAD_ARRAY_LITERAL: 347,
  /**
   * 连续整数 case 的 switch 跳转表：弹出栈顶判别值，常量池索引指向
   * `"min;target0,target1,...,default"` 的绝对跳转目标表。
   */
  SWITCH_INT_TABLE: 348,
  /**
   * 读取模块入口函数（fid 0）自身的句柄：`LOAD_GLOBAL` 对入口函数名的专化。
   * 名字等于入口函数名且入口不是命名函数表达式时发射；运行时仅在 realm 全局
   * 词法环境未遮蔽该名字时走直接句柄，否则按 `LOAD_GLOBAL` 完整语义回退。
   */
  LOAD_ENTRY_FUNC: 349,
  /**
   * 标量替换数组展开守卫：栈上保留 count 个元素；默认数组迭代器时原样保留，
   * 被篡改时按原语义展开并把结果前 count 个下标值写回栈上。
   */
  RESOLVE_ARRAY_SPREAD: 350,
  /** 读取内建 Symbol 的 well-known 属性（如 Symbol.dispose），带全局守卫与快路径。 */
  LOAD_WELL_KNOWN_SYMBOL: 351,
  /**
   * 判断全局内建 Symbol 与 Symbol.dispose 是否未被改写，压入布尔值。
   * 供 using 空 dispose 折叠的运行时守卫使用。
   */
  IS_INTRINSIC_SYMBOL_DISPOSE: 352,
  /**
   * 循环不变量 `BigInt(x)` 外提守卫与缓存：全局 BigInt 仍是内建构造器且
   * 槽位参数为原始值时，把 `BigInt(x)` 结果缓存到目标槽并压入 true，否则
   * 不写缓存并压入 false。
   */
  CACHE_BIGINT_CALL: 353,
  /**
   * 常量乘法累加：`target += first * constants[k]`，无栈效应。
   *
   * 由 `load-local2 target first; binary-const * k; binary +; store-local target`
   * 融合而来（`s += i * 2` 的固定形状）。运行时顺序照搬展开：读两槽（TDZ）→
   * 乘法 → 加法 → target 的 constant / fnNameBinding / tdz 检查 → 写回。
   */
  ADD_ACCUMULATE_MUL_CONST_LOCAL: 361,
  /**
   * 入口函数自递归调用（单个 `slot - constants[k]` 实参）：\[op][slot][const]。
   *
   * 由 `LOAD_ENTRY_FUNC; LOAD_LOCAL_SUB_CONST slot k; CALL_SELF 1` 融合而来
   * （`fib(n - 1)` 的固定形状）。语义与三段展开一致：先按 LOAD_ENTRY_FUNC
   * 解析入口句柄（含词法遮蔽回退），再读槽并减常量，最后按 CALL_SELF 分派。
   */
  CALL_SELF_LOCAL_SUB_CONST: 362,
  /**
   * 槽位与常量相等比较 + 「为假则短跳转」：`[op][slot][constIndex][rel i8]`。
   *
   * 由 `load-local a; push-const k; binary ==` + `branch` 融合而来（`?.` / `??`
   * 判空的固定形状）。展开形态是读槽 + 压常量 + 比较 + 条件跳转四次分发。
   * 运行时同样先读槽（TDZ 检查）再取常量比较；越界时升格为长跳转形态。
   */
  CMP_STRICT_EQUAL_LOCAL_CONST_SHORT: 363,
  CMP_STRICT_EQUAL_LOCAL_CONST: 364,
  CMP_STRICT_NOT_EQUAL_LOCAL_CONST_SHORT: 365,
  CMP_STRICT_NOT_EQUAL_LOCAL_CONST: 366,
  CMP_LOOSE_EQUAL_LOCAL_CONST_SHORT: 367,
  CMP_LOOSE_EQUAL_LOCAL_CONST: 368,
  CMP_LOOSE_NOT_EQUAL_LOCAL_CONST_SHORT: 369,
  CMP_LOOSE_NOT_EQUAL_LOCAL_CONST: 370,
  /** 相等比较短跳的平坦帧无保护变体（槽位无需 TDZ 检查）。 */
  PLAIN_CMP_STRICT_EQUAL_LOCAL_CONST_SHORT: 371,
  PLAIN_CMP_STRICT_NOT_EQUAL_LOCAL_CONST_SHORT: 372,
  PLAIN_CMP_LOOSE_EQUAL_LOCAL_CONST_SHORT: 373,
  PLAIN_CMP_LOOSE_NOT_EQUAL_LOCAL_CONST_SHORT: 374,
  /**
   * 循环步超级指令（短跳转）：`[op][target][base][index][key][rel i8]`。
   *
   * 由 `accum-local-index-local`（`+`）与唯一的 `inc-cmp-local-prop-const`
   * （`<`，first === index、second === base）融合而来：一轮迭代中
   * `target += base[index]`、`index += 1`、`if (index < base[key]) goto loop`
   * 合并为一条指令。先用旧 index 取元素并累加，再对当时的 index 值自增，
   * 最后读 base[key] 比较；异常 / TDZ / const / fnNameBinding 的检查顺序与
   * 两条原指令展开逐项相同。越界时由 build() 升格为长跳转形态。
   */
  ACCUM_INDEX_LOOP_STEP_SHORT: 375,
  /** 循环步超级指令（绝对跳转）：`[op][target][base][index][key][target]`。 */
  ACCUM_INDEX_LOOP_STEP: 376,
  /**
   * for-in 步进融合：`[op][obj][keys][index][key][rel i8 / target]`。
   *
   * 循环头一次性完成「按 index 取下一个键 → index 自增 → key in obj」；命中时
   * 把键写入 key 槽并跳到目标块，未命中在指令内部继续扫描（删除键不执行循环体），
   * 快照耗尽时落空去终结符指定的出口。语义与展开的测试 / 取键 / in 分支 / 自增
   * 完全一致，异常时机也保留：in 的 getter / Proxy 陷阱按原顺序触发。
   */
  FOR_IN_STEP_SHORT: 377,
  /** for-in 步进融合（绝对跳转）。 */
  FOR_IN_STEP: 378,
  /**
   * 数组解构单步：`[op][iterator][done]`。
   *
   * 一次分发完成 IteratorStep + 读取并缓存 done + 按 done 取 value：迭代未结束时
   * 压入 value，done 为真时压入 undefined 且不读取 value（避免触发多余 getter）。
   * done 原值写入 done 槽供解构结束时的 IteratorClose 检查；与展开的 load-local /
   * iterator-step / done / value 分支序列逐项等价。
   */
  ITERATOR_STEP_VALUE: 379,
  /**
   * 循环条件融合：`[op][first][base][index][key][rel i8 / target]`，求
   * `first < base[index][key]`（或 `<=`），为假跳到目标。
   */
  CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT: 380,
  CMP_LESS_THAN_LOCAL_INDEX_PROP: 381,
  CMP_LESS_EQUAL_LOCAL_INDEX_PROP_SHORT: 382,
  CMP_LESS_EQUAL_LOCAL_INDEX_PROP: 383,
  /**
   * 索引属性与常量比较融合：`[op][base][index][key][constIndex][rel i8 / target]`，
   * 求 `base[index][key] < constant`，为假跳到目标。
   */
  CMP_LESS_THAN_INDEX_PROP_CONST_SHORT: 384,
  CMP_LESS_THAN_INDEX_PROP_CONST: 385,
  /**
   * 索引属性与局部槽严格相等比较融合：
   * `[op][base][index][key][other][rel i8 / target]`，求
   * `base[index][key] === other`，为假跳到目标。
   */
  CMP_STRICT_EQUAL_INDEX_PROP_LOCAL_SHORT: 386,
  CMP_STRICT_EQUAL_INDEX_PROP_LOCAL: 387,
  /**
   * `typeof base[key] === constant` 比较融合：
   * `[op][base][key][constIndex][rel i8 / target]`，为假跳到目标。
   */
  TYPEOF_PROPERTY_STRICT_EQUAL_CONST_SHORT: 388,
  TYPEOF_PROPERTY_STRICT_EQUAL_CONST: 389,
  /**
   * 数组解构初始化：`[op][iterator][done]`。
   *
   * 弹出栈顶可迭代对象并执行 GetIterator（内建未篡改数组走快速迭代器），
   * 把迭代器写入 iterator 槽、把 done 槽置为 false。合并 get-iterator +
   * store-local + done=false 三条指令，求值顺序与异常时机相同。
   */
  ITERATOR_INIT: 390,
  /**
   * 解构结束检查：`[op][iterator][done]`。
   *
   * 读 done 槽；为假时读 iterator 槽并执行 IteratorClose（无 return 时无操作）。
   * 合并 load-local done / branch / load-local iterator / iterator-close 序列。
   */
  ITERATOR_CLOSE_IF_NOT_DONE: 391,
  /**
   * 数组解构单步 + 声明初始化：`[op][iterator][done][binding]`。
   *
   * 与 ITERATOR_STEP_VALUE 相同完成迭代步与 done 缓存，同时把取出的值直接
   * 初始化到 binding 槽（不经过操作数栈）。
   */
  ITERATOR_STEP_BINDING: 392,
  /**
   * 二维循环回边融合：`[op][first][base][index][constKey][target]`。
   *
   * 先对 first 槽执行自增（与 INCREMENT_LOCAL 一致），再比较
   * `first < base[index][key]`（或 `<=`）；为真时跳转。
   */
  INC_CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT: 393,
  INC_CMP_LESS_THAN_LOCAL_INDEX_PROP: 394,
  INC_CMP_LESS_EQUAL_LOCAL_INDEX_PROP_SHORT: 395,
  INC_CMP_LESS_EQUAL_LOCAL_INDEX_PROP: 396,
  /**
   * 本地循环步超级指令（短跳转）：`[op][accTarget][first][index][bound][rel i8]`。
   *
   * 由块末 `accum-local`（`+`）与回边 `inc-cmp-local`（`<`）融合而来：先执行
   * `accTarget += first`，再 `index += 1`，最后若 `index < bound` 跳回循环体。
   * 累加与自增的检查顺序与两条原指令逐项相同（读槽 TDZ → 算术可能触发
   * valueOf → accTarget 写保护检查 → 重读 index 槽做自增 → 比较跳转）。
   */
  ACCUM_LOCAL_LOOP_STEP_SHORT: 397,
  /** 本地循环步超级指令（绝对跳转）。 */
  ACCUM_LOCAL_LOOP_STEP: 398,
  /**
   * 乘法累加本地循环步（短跳转）：`accTarget += first * index; index += 1;
   * if (index < bound) jump loop`。对应 `s += i * j` 的内层循环。
   */
  ACCUM_MUL_LOCAL_LOOP_STEP_SHORT: 399,
  /** 乘法累加本地循环步（绝对跳转）。 */
  ACCUM_MUL_LOCAL_LOOP_STEP: 400,
  /**
   * 常量上界本地循环步（短跳转）：`[op][accTarget][first][index][constIndex][rel i8]`。
   *
   * 由三块固定形状（`accum-local` + `inc-local` + `cmp-local-const <`）
   * 融合而来：`accTarget += first; index += 1; if (index < constants[k]) jump loop`。
   * 检查顺序与展开逐项一致，越界时升格为绝对跳转形态。
   */
  ACCUM_LOCAL_CONST_LOOP_STEP_SHORT: 401,
  /** 常量上界本地循环步（绝对跳转）。 */
  ACCUM_LOCAL_CONST_LOOP_STEP: 402,
  /** ADD_LOCAL_TO_ACC_AND_STORE 的平坦帧无保护变体。 */
  PLAIN_ADD_LOCAL_TO_ACC_AND_STORE: 403,
  /**
   * 常量累加循环步（短跳转）：
   * `[op][target][index][bound][constIndex][rel i8]`。
   *
   * 由块末 `accum-const-local`（算术运算符）与回边 `inc-cmp-local`（`<`）
   * 融合而来：`target = target op constants[k]; index += 1;
   * if (index < bound) jump loop`。先完成累加及写保护检查，再重新读取 index
   * 槽自增并比较，检查顺序与两条原指令展开逐项相同。
   */
  ACCUM_ADD_CONST_LOOP_STEP_SHORT: 404,
  /** 常量加法累加循环步（绝对跳转）。 */
  ACCUM_ADD_CONST_LOOP_STEP: 405,
  ACCUM_SUB_CONST_LOOP_STEP_SHORT: 406,
  ACCUM_SUB_CONST_LOOP_STEP: 407,
  ACCUM_MUL_CONST_LOOP_STEP_SHORT: 408,
  ACCUM_MUL_CONST_LOOP_STEP: 409,
  ACCUM_DIV_CONST_LOOP_STEP_SHORT: 410,
  ACCUM_DIV_CONST_LOOP_STEP: 411,
  ACCUM_MOD_CONST_LOOP_STEP_SHORT: 412,
  ACCUM_MOD_CONST_LOOP_STEP: 413,
  /**
   * 本地算术循环步（短跳转）：
   * `[op][target][first][index][bound][rel i8]`。
   *
   * 由块末 `accum-local`（`- * / %`）与回边 `inc-cmp-local`（`<`）融合而来：
   * `target = target op first; index += 1; if (index < bound) jump loop`。
   */
  ACCUM_SUB_LOCAL_LOOP_STEP_SHORT: 414,
  ACCUM_SUB_LOCAL_LOOP_STEP: 415,
  ACCUM_MULTIPLY_LOCAL_LOOP_STEP_SHORT: 416,
  ACCUM_MULTIPLY_LOCAL_LOOP_STEP: 417,
  ACCUM_DIV_LOCAL_LOOP_STEP_SHORT: 418,
  ACCUM_DIV_LOCAL_LOOP_STEP: 419,
  ACCUM_MOD_LOCAL_LOOP_STEP_SHORT: 420,
  ACCUM_MOD_LOCAL_LOOP_STEP: 421,
  /**
   * 常量乘法累加循环步（短跳转）：
   * `[op][target][index][bound][constIndex][rel i8]`。
   *
   * `target += index * constants[k]; index += 1; if (index < bound) jump loop`，
   * 对应 `s += i * 2` 的循环体。
   */
  ACCUM_LOCAL_MUL_CONST_LOOP_STEP_SHORT: 422,
  ACCUM_LOCAL_MUL_CONST_LOOP_STEP: 423,
  /**
   * 数组 for-of 快路径迭代步 + 绑定初始化 + 累加融合：
   * `[op][arr][index][binding][target][target]`。
   *
   * 一轮迭代内完成 `i < arr.length` 判定、`index = i + 1`、把 `arr[i]` 初始化到
   * `binding`、`target += binding` 并跳回循环头；条件不成立时压入 undefined
   * 占位并落空到循环出口。等价于 ARRAY_INDEX_STEP_BRANCH + INIT_BINDING +
   * ADD_LOCAL_TO_ACC_AND_STORE + JUMP_SHORT 的展开序列。
   */
  ARRAY_INDEX_ACCUM_LOOP_STEP: 424,
  /**
   * 槽位属性写入：`[op][obj][key][value]`，无栈效应。
   *
   * 由 `LOAD_LOCAL_PAIR obj key; LOAD_LOCAL value; SET_PROPERTY` 融合而来：
   * 读三槽（TDZ）→ 空值检查 / 私有键校验 → `Reflect.set(Object(obj), key, value, obj)`，
   * 严格模式写入失败抛 TypeError。语义与 SET_PROPERTY 逐项一致。
   */
  SET_PROPERTY_LOCAL: 425,
  /**
   * 槽位属性复合赋值（局部右操作数）：`[op][obj][key][source][result]`，无栈效应。
   *
   * `result = obj[key] op source; obj[key] = result`。顺序照搬展开：
   * 读 obj/key 槽（TDZ）→ 属性读取（getter）→ 读 source 槽（TDZ）→ 二元运算
   * （可能触发 valueOf）→ result 槽写保护检查并写入 → 重读三槽 → SET_PROPERTY 写回。
   */
  PROP_ACCUM_ADD_LOCAL: 426,
  PROP_ACCUM_SUB_LOCAL: 427,
  PROP_ACCUM_MUL_LOCAL: 428,
  PROP_ACCUM_DIV_LOCAL: 429,
  PROP_ACCUM_MOD_LOCAL: 430,
  /**
   * 槽位属性复合赋值（常量右操作数）：`[op][obj][key][result][constIndex]`。
   *
   * `result = obj[key] op constants[k]; obj[key] = result`，语义同上，
   * 右操作数直接取自常量池。
   */
  PROP_ACCUM_ADD_CONST_LOCAL: 431,
  PROP_ACCUM_SUB_CONST_LOCAL: 432,
  PROP_ACCUM_MUL_CONST_LOCAL: 433,
  PROP_ACCUM_DIV_CONST_LOCAL: 434,
  PROP_ACCUM_MOD_CONST_LOCAL: 435,
  /**
   * 局部槽真值分支：`[op][slot][rel i8 / target]`。
   *
   * 由 `LOAD_LOCAL slot; JUMP_IF_FALSE` 融合而来（`if (x)` / `while (x)` 的固定
   * 形状）：读槽（TDZ 检查）→ ToBoolean → 为假时跳转，栈效应为 0。
   */
  JUMP_IF_FALSE_LOCAL_SHORT: 436,
  JUMP_IF_FALSE_LOCAL: 437,
  /**
   * 局部槽真值分支（取反）：`[op][slot][rel i8 / target]`。
   *
   * 由 `LOAD_LOCAL slot; NOT; JUMP_IF_FALSE` 融合而来（`if (!x)` 的固定形状）：
   * 读槽（TDZ 检查）→ ToBoolean → 为真时跳转（等价于 `!x` 为假），栈效应为 0。
   */
  JUMP_IF_TRUE_LOCAL_SHORT: 438,
  JUMP_IF_TRUE_LOCAL: 439,
  /**
   * 栈顶值与常量比较 + 「为假则跳转」：`[op][constIndex][rel i8 / target]`。
   *
   * 由 `PUSH_CONST k; BINARY 比较; JUMP_IF_FALSE` 融合而来（`i % 2 === 0`、
   * `o.x > 0` 等表达式的条件分支）。弹出栈顶值与常量按原生运算符语义比较
   * （可能触发用户 valueOf），结果为假时跳转；栈效应 -1。
   */
  CMP_LESS_THAN_TOP_CONST_SHORT: 440,
  CMP_LESS_THAN_TOP_CONST: 441,
  CMP_LESS_EQUAL_TOP_CONST_SHORT: 442,
  CMP_LESS_EQUAL_TOP_CONST: 443,
  CMP_GREATER_THAN_TOP_CONST_SHORT: 444,
  CMP_GREATER_THAN_TOP_CONST: 445,
  CMP_GREATER_EQUAL_TOP_CONST_SHORT: 446,
  CMP_GREATER_EQUAL_TOP_CONST: 447,
  CMP_STRICT_EQUAL_TOP_CONST_SHORT: 448,
  CMP_STRICT_EQUAL_TOP_CONST: 449,
  CMP_STRICT_NOT_EQUAL_TOP_CONST_SHORT: 450,
  CMP_STRICT_NOT_EQUAL_TOP_CONST: 451,
  CMP_LOOSE_EQUAL_TOP_CONST_SHORT: 452,
  CMP_LOOSE_EQUAL_TOP_CONST: 453,
  CMP_LOOSE_NOT_EQUAL_TOP_CONST_SHORT: 454,
  CMP_LOOSE_NOT_EQUAL_TOP_CONST: 455,
  /**
   * 值位置的局部槽比较：`[op][first][second]`，栈 [] → [boolean]。
   *
   * 由 `LOAD_LOCAL_PAIR first second; BINARY 比较` 融合而来：先读两个槽位
   * （TDZ 检查），再按原生运算符语义比较并压入布尔结果。
   */
  LESS_THAN_LOCALS: 456,
  LESS_EQUAL_LOCALS: 457,
  GREATER_THAN_LOCALS: 458,
  GREATER_EQUAL_LOCALS: 459,
  STRICT_EQUAL_LOCALS: 460,
  STRICT_NOT_EQUAL_LOCALS: 461,
  LOOSE_EQUAL_LOCALS: 462,
  LOOSE_NOT_EQUAL_LOCALS: 463,
  /**
   * 属性链两级常量键读取（局部接收者）：`[op][slot][key1][key2]`，栈 [] → [value]。
   *
   * 由 `GET_PROPERTY_LOCAL_CONST slot key1; GET_PROPERTY_CONST key2` 融合而来
   * （`o.a.b` 的固定形状）。语义顺序照搬展开：读槽（TDZ）→ 读取 `obj[key1]`
   * （null 检查 / 私有键校验 / getter）→ 读取结果上的 `[key2]`。
   */
  GET_PROPERTY_LOCAL_CONST_CHAIN: 464,
  /**
   * 属性链两级读取（动态键 + 常量键）：`[op][obj][key][key2]`，栈 [] → [value]。
   *
   * 由 `GET_PROPERTY_LOCAL_DYNAMIC obj key; GET_PROPERTY_CONST key2` 融合而来
   * （`a[i].x` / `o[k].b` 的固定形状）。读两个槽（TDZ）→ 读取 `obj[key]` →
   * 读取结果上的 `[key2]`。
   */
  GET_PROPERTY_LOCAL_DYNAMIC_CONST: 465,
  /**
   * 属性链两级常量键读取（栈顶接收者）：`[op][key1][key2]`，栈 [base] → [value]。
   *
   * 由 `GET_PROPERTY_CONST key1; GET_PROPERTY_CONST key2` 融合而来
   * （`foo().a.b` 的固定形状）：弹出栈顶值 → 读取 `[key1]` → 读取 `[key2]`。
   */
  GET_PROPERTY_CONST_CHAIN: 466,
  /**
   * 循环计划：执行常量池中编译期编排好的整段简单计数循环。
   *
   * 操作数是计划字符串的常量索引（计划内联槽位号与常量值，不引用其它常量
   * 下标，常量池扰动只移动计划字符串本身）。运行时一次分发后在紧凑的 JS
   * 循环里跑完所有迭代，语义与逐轮执行原循环步完全等价。
   */
  LOOP_PLAN: 467,
  /**
   * 窥视操作数栈顶（自调用点已解析的被调用者）：等于模块入口函数句柄时
   * 压入 true，否则压入 false。供自递归内联的调用点守卫使用。
   */
  GUARD_SELF_CALLEE: 468,
  /**
   * 栈顶常量键属性读取并保留接收者：栈 `[obj]` → `[obj, obj[key]]`。
   *
   * 由 `DUP; GET_PROPERTY_CONST key` 融合而来（方法调用 `obj.m(...)` 与
   * `dup` 后读属性的固定形状），省去一次栈复制分发。
   */
  DUP_GET_PROPERTY_CONST: 469,
  /**
   * 零实参方法调用：栈 `[receiver]` → `[result]`。
   *
   * 由 `DUP; GET_PROPERTY_CONST key; CALL 0` 融合而来（`obj.m()` 的固定形状）：
   * 读取方法（保留 getter / 抛错顺序）后以 receiver 为 this 调用，省去两次分发。
   */
  CALL_METHOD_CONST: 470,
  /**
   * 常量键属性写入：`[op][objSlot][valueSlot][keyConst]`，栈 [] → []。
   *
   * 由 `store-const-local key; copy-local value; set-property-local obj keySlot valueSlot`
   * 融合而来（`this.x = x` / `o.a = v` 的固定形状）：键取自常量池，省去键槽
   * 构造与两次搬运分发。处理器用预计算的私有键标志表判定私有键，普通键在
   * 严格帧下走直接赋值快路径；读槽 TDZ / 空值检查顺序与展开一致。
   */
  SET_PROPERTY_CONST_LOCAL: 471,
  /**
   * 常量键对象字面量：`[constKeysJson]`，栈 `[v0..vN-1]` → `[obj]`。
   *
   * 静态键对象字面量由构建期直接编码键列表（JSON 字符串常量，运行时按常量池
   * 下标缓存解析结果），省去每键一次 PUSH_CONST 与栈上的键值成对搬运；
   * 属性按 CreateDataProperty 语义依序定义，重复键后写覆盖前写。
   */
  MAKE_OBJECT_KEYS: 472,
  /**
   * 常量键值属性写入：`[op][objSlot][keyConst][valueConst]`，栈 [] → []。
   *
   * 由 `store-const-local key; store-const-local value; set-property-local` 融合
   * 而来（`this.label = "sq"` / `o.n = 0` 的固定形状）：键与值都取自常量池，
   * 省去两次常量槽写入与分发；常量池布局与 GET_PROPERTY_LOCAL_CONST_CHAIN 相同。
   */
  SET_PROPERTY_CONST2_LOCAL: 473,
  /**
   * 可选中属性读取：`[op][slot][keyConst]`，`slot = slot == null ? undefined : slot[key]`。
   *
   * 由 `?.` 判空菱形（cmp-local-const == null + 空值块 + 属性块）融合而来：
   * 省去每步一次条件跳转与两条块内指令分发；基值 nullish 时不读取属性，
   * 否则属性读取语义（getter / Proxy / 私有键品牌校验 / 原始值装箱）与
   * GET_PROPERTY_LOCAL_CONST 完全一致。
   */
  OPTIONAL_GET_PROPERTY_CONST: 474,
  /**
   * 空值合并常量选择：`[op][slot][valueConst]`，`slot = slot == null ? value : slot`。
   *
   * 由 `??` 常量右操作数的判空菱形融合而来：非空值不写槽，空值写入常量并保留
   * constant / fnNameBinding / TDZ 写保护检查顺序。
   */
  NULLISH_SELECT_LOCAL: 475,
  /**
   * 属性链两级常量键比较 + 为假短跳转：
   * `[op][first][base][key1][key2][rel i8]`，求 `first < base[key1][key2]`。
   *
   * 由 `LOAD_LOCAL_PAIR; GET_PROPERTY_CONST; GET_PROPERTY_CONST; BINARY <;
   * JUMP_IF_FALSE` 融合而来（`i < block.effects.length` 的循环条件）。读槽 TDZ →
   * 两级属性读取（含 null 检查 / 私有键校验 / getter）→ 原生比较 → 为假跳转，
   * 顺序与展开逐项一致。
   */
  CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT: 476,
  CMP_LESS_THAN_LOCAL_PROP_CHAIN: 477,
  CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT: 478,
  CMP_LESS_EQUAL_LOCAL_PROP_CHAIN: 479,
  /**
   * 回边属性链比较（短跳转）：`[op][first][base][key1][key2][rel i8]`。
   *
   * 先对 first 槽自增（与 INCREMENT_LOCAL 一致），再按展开形态比较
   * `first < base[key1][key2]`，为真时跳转（继续循环）。
   */
  INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT: 480,
  INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN: 481,
  INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT: 482,
  INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN: 483,
  /**
   * 动态键属性与 undefined 严格相等比较 + 为假短跳转：
   * `[op][base][key][rel i8]`，求 `base[key] === undefined`。
   *
   * 由 `GET_PROPERTY_LOCAL_DYNAMIC; PUSH_UNDEFINED; BINARY ===; JUMP_IF_FALSE`
   * 融合而来：读两槽（TDZ）→ 属性读取（含 null 检查 / 私有键 / getter）→ 比较。
   */
  CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC_SHORT: 484,
  CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC: 485,
  /**
   * 动态键属性与局部槽严格不等比较 + 为假短跳转：
   * `[op][base][key][other][rel i8]`，求 `base[key] !== other`。
   *
   * 由 `GET_PROPERTY_LOCAL_DYNAMIC; LOAD_LOCAL other; BINARY !==; JUMP_IF_FALSE`
   * 融合而来：读 base / key 槽（TDZ）→ 属性读取 → 读 other 槽（TDZ）→ 比较；
   * 属性 getter 抛错时 other 的 TDZ 检查不会发生，与展开形态一致。
   */
  CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL_SHORT: 486,
  CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL: 487,
  /**
   * 槽位属性链 + 索引读取：`[op][base][index][keyConst]`，栈 [] → [value]。
   *
   * 由 `GET_PROPERTY_LOCAL_CONST base key; LOAD_LOCAL index; GET_PROPERTY` 融合
   * 而来（`block.next[target]` 的固定形状）：读 base 槽（TDZ）→ 读取 `base[key]`
   * → 读 index 槽（TDZ）→ 读取 `[index]`。
   */
  GET_PROPERTY_LOCAL_CONST_INDEX: 488,
  /**
   * 栈顶属性链 + 索引读取：`[op][index][keyConst]`，栈 [base] → [value]。
   *
   * 由 `GET_PROPERTY_CONST key; LOAD_LOCAL index; GET_PROPERTY` 融合而来
   * （`block.effects[i]` 的固定形状）：弹出 base → 读取 `base[key]` → 读 index
   * 槽（TDZ）→ 读取 `[index]`。
   */
  GET_PROPERTY_CONST_INDEX: 489,
  /**
   * 双层动态键索引读取：`[op][base][key][index]`，栈 [] → [value]。
   *
   * 由 `GET_PROPERTY_LOCAL_DYNAMIC base key; LOAD_LOCAL index; GET_PROPERTY` 融合
   * 而来（`m[i][j]` 的固定形状）：读 base / key 槽（TDZ）→ 读取 `base[key]` →
   * 读 index 槽（TDZ）→ 读取 `[index]`。
   */
  GET_PROPERTY_LOCAL_DYNAMIC_INDEX: 490,
  /**
   * 索引链读取：`[op][base][keyBase][keyIndex]`，栈 [] → [value]。
   *
   * 由 `LOAD_LOCAL_PAIR base keyBase; LOAD_LOCAL keyIndex; GET_PROPERTY;
   * GET_PROPERTY` 融合而来（`a[b[i]]` 的固定形状）：依次读三个槽（TDZ）→
   * 读取 `keyBase[keyIndex]` → 读取 `base[中间值]`。
   */
  GET_PROPERTY_LOCAL_INDEX_CHAIN: 491,
  /**
   * 槽位属性累加（语句位置）：`[op][target][base][keyConst]`，无栈效应。
   *
   * 由 `LOAD_LOCAL_PAIR target base; GET_PROPERTY_CONST key; BINARY op;
   * STORE_LOCAL target` 融合而来（`s += o.x` 的固定形状）。运行时顺序照搬
   * 展开：读 target / base 槽（TDZ）→ 属性读取 → 算术（可能 valueOf）→
   * target 写保护检查 → 写回。
   */
  ADD_ACCUMULATE_LOCAL_PROP: 492,
  SUB_ACCUMULATE_LOCAL_PROP: 493,
  MUL_ACCUMULATE_LOCAL_PROP: 494,
  DIV_ACCUMULATE_LOCAL_PROP: 495,
  MOD_ACCUMULATE_LOCAL_PROP: 496,
  /**
   * 槽位属性累加（值位置）：`[op][target][base][keyConst]`，栈 [] → [result]。
   *
   * 与无 `_PUSH` 形态相同，另在写回后把结果压栈，对应展开形态里的
   * `DUP; STORE_LOCAL target`（赋值表达式结果被后续使用）。
   */
  ADD_ACCUMULATE_LOCAL_PROP_PUSH: 497,
  SUB_ACCUMULATE_LOCAL_PROP_PUSH: 498,
  MUL_ACCUMULATE_LOCAL_PROP_PUSH: 499,
  DIV_ACCUMULATE_LOCAL_PROP_PUSH: 500,
  MOD_ACCUMULATE_LOCAL_PROP_PUSH: 501,
  /**
   * 属性索引链累加（语句位置）：`[op][target][base][index][keyConst]`，无栈效应。
   *
   * 由 `LOAD_LOCAL_PAIR target base; GET_PROPERTY_CONST key; LOAD_LOCAL index;
   * GET_PROPERTY; BINARY op; STORE_LOCAL target` 融合而来
   * （`s += o.arr[i]` 的固定形状）。
   */
  ADD_ACCUMULATE_LOCAL_PROP_INDEX: 502,
  SUB_ACCUMULATE_LOCAL_PROP_INDEX: 503,
  MUL_ACCUMULATE_LOCAL_PROP_INDEX: 504,
  DIV_ACCUMULATE_LOCAL_PROP_INDEX: 505,
  MOD_ACCUMULATE_LOCAL_PROP_INDEX: 506,
  /**
   * 属性索引链累加（值位置）：`[op][target][base][index][keyConst]`，
   * 栈 [] → [result]。对应展开形态末尾的 `DUP; STORE_LOCAL target`。
   */
  ADD_ACCUMULATE_LOCAL_PROP_INDEX_PUSH: 507,
  SUB_ACCUMULATE_LOCAL_PROP_INDEX_PUSH: 508,
  MUL_ACCUMULATE_LOCAL_PROP_INDEX_PUSH: 509,
  DIV_ACCUMULATE_LOCAL_PROP_INDEX_PUSH: 510,
  MOD_ACCUMULATE_LOCAL_PROP_INDEX_PUSH: 511,
  /**
   * 双重索引累加（语句位置）：`[op][target][base][index1][index2]`，无栈效应。
   *
   * 由 `LOAD_LOCAL_PAIR target base; LOAD_LOCAL index1; GET_PROPERTY;
   * LOAD_LOCAL index2; GET_PROPERTY; BINARY op; STORE_LOCAL target` 融合而来
   * （`s += m[i][j]` 的固定形状）。
   */
  ADD_ACCUMULATE_LOCAL_DOUBLE_INDEX: 512,
  SUB_ACCUMULATE_LOCAL_DOUBLE_INDEX: 513,
  MUL_ACCUMULATE_LOCAL_DOUBLE_INDEX: 514,
  DIV_ACCUMULATE_LOCAL_DOUBLE_INDEX: 515,
  MOD_ACCUMULATE_LOCAL_DOUBLE_INDEX: 516,
  /**
   * 双重索引累加（值位置）：`[op][target][base][index1][index2]`，
   * 栈 [] → [result]。对应展开形态末尾的 `DUP; STORE_LOCAL target`。
   */
  ADD_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH: 517,
  SUB_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH: 518,
  MUL_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH: 519,
  DIV_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH: 520,
  MOD_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH: 521,
} as const;

export type Opcode = (typeof OP)[keyof typeof OP];

/**
 * 编号 → 名称的反查表：名字只写在 `OP` 的键上，这里一次性展开。
 *
 * 只在编译器 / 工具侧构建（模块加载时遍历 198 个键），运行时不引用本模块。
 */
const NAME_BY_ID: (string | undefined)[] = [];
for (const [name, id] of Object.entries(OP)) NAME_BY_ID[id] = name;

/** 取 Opcode 的名称；未知编号回退为 `UNKNOWN_<n>`，便于诊断。 */
export function opcodeName(op: number): string {
  return NAME_BY_ID[op] ?? `UNKNOWN_${op}`;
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
    case LAYOUT_SLOT3_CONST_TARGET:
      return "slot,slot,slot,const,target";
    case LAYOUT_SLOT3_CONST_TARGET_I8:
      return "slot,slot,slot,const,target:i8";
    case LAYOUT_SLOT4_TARGET:
      return "slot,slot,slot,slot,target";
    case LAYOUT_SLOT4_TARGET_I8:
      return "slot,slot,slot,slot,target:i8";
    case LAYOUT_SLOT4:
      return "slot,slot,slot,slot";
    case LAYOUT_SLOT3_CONST:
      return "slot,slot,slot,const";
    case LAYOUT_SLOT_CONST_TARGET:
      return "slot,const,target";
    case LAYOUT_SLOT_CONST_TARGET_I8:
      return "slot,const,target:i8";
    case LAYOUT_SLOT_TARGET:
      return "slot,target";
    case LAYOUT_SLOT_TARGET_I8:
      return "slot,target:i8";
    case LAYOUT_CONST_TARGET:
      return "const,target";
    case LAYOUT_CONST_TARGET_I8:
      return "const,target:i8";
    case LAYOUT_SLOT_CONST2:
      return "slot,const,const";
    case LAYOUT_CONST2:
      return "const,const";
    case LAYOUT_SLOT2_CONST2_TARGET_I8:
      return "slot,slot,const,const,target:i8";
    case LAYOUT_SLOT2_CONST2_TARGET:
      return "slot,slot,const,const,target";
    case LAYOUT_SLOT3_TARGET_I8:
      return "slot,slot,slot,target:i8";
    case LAYOUT_SLOT3_TARGET:
      return "slot,slot,slot,target";
    case LAYOUT_SLOT_CONST:
      return "slot,const";
    case LAYOUT_SLOT2_CONST:
      return "slot,slot,const";
    default:
      return "<invalid>";
  }
}
