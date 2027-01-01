/* eslint-disable eqeqeq */
/**
 * 运行时内部辅助：栈操作、类型转换、句柄判断、宿主调用、异常查找。
 *
 * 分节约定（新增函数请按语义归入对应节）：
 * - 栈操作与参数：stPush / stPop / copyArgs / makeArgumentsObject
 * - 类型转换：toPropertyKey / toNumeric / forInKeys
 * - 句柄与品牌：isHandle / isClassHandle / addBrand / hasBrand / brands
 * - 宿主调用：callHost / getPrivateMember
 * - 异常表与函数元数据：findHandler / isAsync / isGenerator / foldDisposeErrors
 *
 * 品牌与 isClassHandle 虽服务 class 语义，但核心的 CONSTRUCT / SUPER_CALL /
 * GET_PROPERTY_CONST 也直接调用（构造、super、mangled 私有键读取是通用对象语义），
 * 因此留在 core 共享，不搬进 classes 特性，否则会形成 core → 特性的反向依赖。
 */

import type {
  BytecodeModule,
  ExceptionEntry,
} from "../../bytecode/container.js";
import { createBareArray } from "../bare-array.js";
import { envParent } from "../frame.js";
import type { Cell, EnvironmentRecord } from "../frame.js";
import { throwStackUnderflowError } from "./errors.js";
import { CLASS_META } from "./types.js";
import type { Value, FunctionHandle, ClassHandle, VMFrame } from "./types.js";

export const NO_NAME = 4294967295;

/**
 * 内部快速迭代器：标记对象，不被用户代码观察到。
 *
 * `ITERATOR_OPEN` / `GET_ITERATOR` 在内建数组且 Symbol.iterator 未被篡改时压入它，
 * `ITERATOR_NEXT_*_BRANCH` 与展开相关指令识别后直接按下标取值，跳过 next() 调用与结果对象。
 */
export const FAST_ITER: symbol = Symbol("byteveil.fastIterator");
export interface FastIter {
  [FAST_ITER]: true;
  arr: readonly Value[];
  idx: number;
}
/** 固定隐藏类的内部快速迭代器：避免计算符号键导致字典模式分配。 */
class FastArrayIterator implements FastIter {
  readonly [FAST_ITER] = true as const;
  arr: readonly Value[];
  idx = 0;
  constructor(arr: readonly Value[]) {
    this.arr = arr;
  }
}
/** 创建内建数组快速迭代器（仅由 ITERATOR_OPEN / GET_ITERATOR 调用）。 */
export function makeFastIterator(arr: readonly Value[]): FastIter {
  return new FastArrayIterator(arr);
}
/** 快速路径判据：内部数组迭代器标记。 */
export function isFastIterator(value: Value): value is FastIter {
  return value !== null && typeof value === "object" && FAST_ITER in value;
}

/** 模块加载时定型的内建数组迭代器：用户篡改原型后不再相等。 */
const ARRAY_ITERATOR = Array.prototype[Symbol.iterator];

/**
 * 数组字面量展开守卫：仅当数组自身及原型链上的 Symbol.iterator 仍是内建实现时
 * 才允许把 `[...[a, b]]` 折叠为字面量数组本身（跳过一次浅拷贝与迭代协议）。
 */
export function isUntamperedArrayIterator(value: Value): boolean {
  return (
    Array.isArray(value) &&
    (value as Value[])[Symbol.iterator] === ARRAY_ITERATOR
  );
}

/** 内建数组迭代器是否仍挂在 Array.prototype 上（供标量替换展开守卫使用）。 */
export function hasDefaultArrayIterator(): boolean {
  return (
    (Array.prototype as unknown as Value[])[Symbol.iterator] === ARRAY_ITERATOR
  );
}

// ── 操作数栈 ──
// 帧的操作数栈用「截断原型链的数组 + 栈指针（frame.sp）+ 下标访问」表示。
// 裸数组的定义与理由见 `runtime/bare-array.ts`（同一份实现也被环境记录复用）。
//
// 为什么不是普通数组的 push/pop：早先的实现给每个栈实例装了 null 原型，同时把
// push/pop/slice 等挂成自有属性（本意是隔离用户对 Array.prototype 的改写）。
// 代价是每次栈操作都要在字典属性上查找再间接调用，实测比下标访问慢 60~110 倍。

/** 创建帧的操作数栈：下标写入时由 V8 自动扩容。 */
export function createOperandStack(): Value[] {
  return createBareArray<Value>();
}

/** 压栈。 */
export function stPush(f: VMFrame, v: Value): void {
  f.stack[f.sp++] = v;
}

/** 压入 number 值（不做 tag 检查，供数值指令快路径使用）。 */
export function stPushNum(f: VMFrame, v: number): void {
  f.stack[f.sp++] = v;
}

/** 一次压入两个值（LOAD_LOCAL_PAIR 等）。 */
export function stPush2(f: VMFrame, a: Value, b: Value): void {
  const sp = f.sp;
  f.stack[sp] = a;
  f.stack[sp + 1] = b;
  f.sp = sp + 2;
}

/** 弹出栈顶（空栈则报下溢）。 */
export function stPop(f: VMFrame): Value {
  const sp = f.sp - 1;
  if (sp < 0) {
    throwStackUnderflowError();
  }
  f.sp = sp;
  return f.stack[sp];
}

/** 读取栈顶但不弹出（DUP 等）。空栈返回 undefined，与下标语义一致。 */
export function stPeek(f: VMFrame): Value {
  return f.stack[f.sp - 1];
}

/**
 * 取走栈顶 n 个值（保持原顺序），等价于旧实现的 stack.splice(sp - n, n)。
 *
 * 参数个数 ≤ 4 时用**数组字面量**直接取：字面量的索引由引擎按
 * CreateDataProperty 安装，不经过 [[Set]]，因此既不会被用户在
 * Array.prototype 上安装的只读数字属性 / setter 拦截（Test262 有这类用例），
 * 又能保持 PACKED 元素。比 `new Array(n)` + 逐槽写入快一档；实测闭包场景
 * −15%（argv 每个 CALL 都要建一个）。
 *
 * 更大的 n 用裸数组（见 {@link createBareArray}）+ 逐槽写入：同样不会被原型链
 * 上的数字属性拦截，且元素保持快速模式。两个分支语义等价——返回值只作为
 * array-like 传给 pushFrame / 宿主内建，真正的数组方法与迭代由 REST、
 * arguments 构造按需转换。
 */
export function stTakeTop(f: VMFrame, n: number): Value[] {
  const base = f.sp - n;
  if (base < 0) {
    throwStackUnderflowError();
  }
  f.sp = base;
  const stack = f.stack;
  switch (n) {
    case 0:
      return [];
    case 1:
      return [stack[base]!];
    case 2:
      return [stack[base]!, stack[base + 1]!];
    case 3:
      return [stack[base]!, stack[base + 1]!, stack[base + 2]!];
    case 4:
      return [
        stack[base]!,
        stack[base + 1]!,
        stack[base + 2]!,
        stack[base + 3]!,
      ];
  }
  const out = createBareArray<Value>(n);
  for (let i = 0; i < n; i++) out[i] = stack[base + i]!;
  return out;
}

/** 把 stTakeTop 给出的 array-like 转成可迭代的真数组（仅在 REST / arguments 等需要时调用）。 */
export function toIterableArgs(args: Value[]): Value[] {
  return Array.prototype.slice.call(args) as Value[];
}

/**
 * 取走栈顶 n 个值并返回**真数组**。
 * 只用于会把结果暴露给用户的场景（MAKE_ARRAY）：用户数组必须有 Array.prototype。
 * 内部使用（CALL/参数/对象字面量）用 {@link stTakeTop} 的结果即可：它只被当作
 * array-like 读，原型链上有没有 Array.prototype 都不影响语义。
 */
export function stTakeTopArray(f: VMFrame, n: number): Value[] {
  const out = stTakeTop(f, n);
  // ≤4 个实参时 stTakeTop 返回的已经是带 Array.prototype 的字面量数组，无需再设。
  if (n > 4) Object.setPrototypeOf(out, Array.prototype);
  return out;
}

// 内部复制实参：不能用 Array.from —— 它会读取元素的 Symbol.iterator，
// 用户覆盖 Array.prototype[Symbol.iterator] 时会把 VM 自身拖入递归。
export function copyArgs(source: ArrayLike<Value> | null | undefined): Value[] {
  if (source == null) return [];
  const n = source.length >>> 0;
  // 小数组（绝大多数调用）用**数组字面量**取：索引由引擎按 CreateDataProperty
  // 安装，不经过 [[Set]]，因此不会被 Object.prototype 上的数字 setter / 只读
  // 属性拦截，元素也保持 PACKED。此前一律走逐槽 defineProperty 循环，单次复制
  // 是每次顶层调用的固定开销之一（见 stTakeTop 同样的处理）。
  switch (n) {
    case 0:
      return [];
    case 1:
      return [source[0]];
    case 2:
      return [source[0], source[1]];
    case 3:
      return [source[0], source[1], source[2]];
    case 4:
      return [source[0], source[1], source[2], source[3]];
  }
  const out: Value[] = [];
  for (let i = 0; i < n; i++) {
    // 不能用 push / 下标赋值：用户可能在 Object.prototype 上安装数字 setter，
    // push 会沿原型链触发它并造成递归。defineProperty 直接创建自有索引。
    Object.defineProperty(out, String(i), {
      value: source[i],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  out.length = n;
  return out;
}

/** 非严格 arguments 的 callee 占位：真正的 caller 检测由宿主扩展决定。 */
function argumentsCalleePlaceholder(): void {}
// 运行时代码是 ES module，函数默认带严格模式的 caller 毒化访问器；
// Test262 允许实现不支持 caller 时返回 undefined，这里用自有属性覆盖。
Object.defineProperty(argumentsCalleePlaceholder, "caller", {
  value: undefined,
  writable: false,
  enumerable: false,
  configurable: true,
});

/**
 * for-in 的键快照：先自身、再逐级原型，跳过已出现的同名键（即使被遮蔽的
 * 属性不可枚举也不会在原型链上重现）。null / undefined 按规范不抛错地跳过。
 */
export function forInKeys(value: Value): string[] {
  if (value === null || value === undefined) return [];
  // 原生 for-in 的枚举顺序、原型链遮蔽（含自身不可枚举属性遮蔽原型同名
  // 可枚举属性）与 Proxy 陷阱调用都与规范一致，且不需要逐键分配描述符对象
  // 与去重 Set。这里只在进入循环前收集快照，循环体内不再有用户代码。
  const keys: string[] = [];
  for (const key in value as object) keys.push(key);
  return keys;
}

/** 数组索引形式的属性键（"0"、"1"…），其它键返回 undefined。 */
function toArrayIndex(prop: PropertyKey): number | undefined {
  if (typeof prop !== "string") return undefined;
  const n = Number(prop);
  if (!Number.isInteger(n) || n < 0 || n >= 4294967295) return undefined;
  if (String(n) !== prop) return undefined;
  return n;
}

/**
 * 严格模式 arguments exotic 工厂：静态函数，不依赖 new Function / eval，
 * 因此在 CSP `script-src 'self'`（无 unsafe-eval）下同样可用。
 */
function createStrictArguments(..._args: Value[]): Value {
  // 必须返回 arguments 本体以复用宿主 arguments exotic 对象，不能改成 rest 数组。
  // eslint-disable-next-line prefer-rest-params
  return arguments;
}

// 缓存在模块加载时，避免用户改写 Function.prototype.apply 影响内部构造。
const reflectApply = Reflect.apply;
const defineProperty = Object.defineProperty;
const setPrototypeOf = Object.setPrototypeOf;
const hasOwn = Object.prototype.hasOwnProperty;
const objectPrototype = Object.prototype;
const arrayIterator = Array.prototype[Symbol.iterator];
const symbolIterator = Symbol.iterator;
const symbolToStringTag = Symbol.toStringTag;

// 描述符对象复用：defineProperty 是同步内建，期间不执行任何用户代码，
// 每次只改 value 字段即可，避免每次调用分配 4 个描述符对象。
const LENGTH_DESC = {
  value: 0,
  writable: true,
  enumerable: false,
  configurable: true,
};
const CALLEE_DESC = {
  value: undefined as unknown,
  writable: true,
  enumerable: false,
  configurable: true,
};
const ITERATOR_DESC = {
  value: arrayIterator,
  writable: true,
  enumerable: false,
  configurable: true,
};
const TO_STRING_TAG_DESC = {
  value: "Arguments",
  writable: false,
  enumerable: false,
  configurable: true,
};

/**
 * 用对象字面量装入索引，再定义 length / callee / 迭代器与标签。
 *
 * 纯 JS 拿不到宿主 arguments exotic（ESM 恒严格，且 CSP 禁止动态函数），
 * 只能用普通对象模拟；旧实现对每个索引逐项分配描述符后走 defineProperties，
 * 单次约 1.6µs，是 arguments 场景相对基线的回退来源。字面量的数字键经
 * CreateDataProperty 安装，既不触发 Object.prototype 上的数字 setter，也免掉
 * 逐索引的 defineProperty；非枚举属性仍需 defineProperty（规范要求）。
 */
function createSloppyArgumentsObject(
  args: Value[],
  calleeValue: Value,
): Record<PropertyKey, unknown> {
  const n = args.length;
  let object: Record<PropertyKey, unknown>;
  // 常见实参个数展开为定长字面量：V8 可为相同形状复用隐藏类，且数字键走快元素。
  switch (n) {
    case 0:
      object = {};
      break;
    case 1:
      object = { 0: args[0] };
      break;
    case 2:
      object = { 0: args[0], 1: args[1] };
      break;
    case 3:
      object = { 0: args[0], 1: args[1], 2: args[2] };
      break;
    case 4:
      object = { 0: args[0], 1: args[1], 2: args[2], 3: args[3] };
      break;
    case 5:
      object = {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        4: args[4],
      };
      break;
    case 6:
      object = {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        4: args[4],
        5: args[5],
      };
      break;
    case 7:
      object = {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        4: args[4],
        5: args[5],
        6: args[6],
      };
      break;
    case 8:
      object = {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        4: args[4],
        5: args[5],
        6: args[6],
        7: args[7],
      };
      break;
    default: {
      // 长实参列表走无原型对象：赋值不会经过 Object.prototype 的 setter，
      // 随后再接回 Object.prototype，保持与宿主 arguments 一致的原型链。
      const bare = Object.create(null) as Record<PropertyKey, unknown>;
      for (let i = 0; i < n; i++) bare[i] = args[i];
      setPrototypeOf(bare, objectPrototype);
      object = bare;
      break;
    }
  }
  LENGTH_DESC.value = n;
  defineProperty(object, "length", LENGTH_DESC);
  CALLEE_DESC.value = calleeValue;
  defineProperty(object, "callee", CALLEE_DESC);
  defineProperty(object, symbolIterator, ITERATOR_DESC);
  defineProperty(object, symbolToStringTag, TO_STRING_TAG_DESC);
  return object;
}

/**
 * 编译产物中静态声明的非严格 arguments 工厂（`function(){ return arguments; }`）。
 *
 * 该函数必须声明在产物的**非严格脚本作用域**，才能返回宿主原生 sloppy arguments
 * exotic（快元素存储 + 可写 callee）。ES module 恒为严格代码，拿不到 sloppy
 * arguments，此时探测失败并退回等价对象，语义不变。全程不执行动态代码。
 * 运行时自身不生成任何动态代码，只接受产物注入的静态工厂。
 */
let sloppyArgumentsFactory: ((...args: Value[]) => Value) | undefined;

/** 探测工厂是否真的返回非严格 arguments：严格 arguments 的 callee 是访问器。 */
function isSloppyArgumentsFactory(
  factory: (...args: Value[]) => Value,
): boolean {
  try {
    const probe = factory(0);
    const desc = Object.getOwnPropertyDescriptor(probe, "callee");
    return desc !== undefined && "value" in desc;
  } catch {
    return false;
  }
}

/**
 * 只读 arguments 的轻量对象。
 *
 * 编译期已证明该函数的 arguments 只做属性读取（不逃逸、不被改写），因此属性
 * 描述符与可枚举性不可能被观察到，无需逐项 defineProperty；用对象字面量一次性
 * 建出相同读取结果即可。读取键的动态性不影响语义：缺失属性仍沿 Object.prototype
 * 查找，内置符号迭代器与 callee 也与规范一致。
 */
function createReadOnlyArgumentsObject(
  args: Value[],
  calleeValue: Value,
): Record<PropertyKey, unknown> {
  switch (args.length) {
    case 0:
      return {
        length: 0,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    case 1:
      return {
        0: args[0],
        length: 1,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    case 2:
      return {
        0: args[0],
        1: args[1],
        length: 2,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    case 3:
      return {
        0: args[0],
        1: args[1],
        2: args[2],
        length: 3,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    case 4:
      return {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        length: 4,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    case 5:
      return {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        4: args[4],
        length: 5,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    case 6:
      return {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        4: args[4],
        5: args[5],
        length: 6,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    case 7:
      return {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        4: args[4],
        5: args[5],
        6: args[6],
        length: 7,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    case 8:
      return {
        0: args[0],
        1: args[1],
        2: args[2],
        3: args[3],
        4: args[4],
        5: args[5],
        6: args[6],
        7: args[7],
        length: 8,
        callee: calleeValue,
        [symbolIterator]: arrayIterator,
      };
    default:
      return createSloppyArgumentsObject(args, calleeValue);
  }
}

/** 注入产物静态生成的非严格 arguments 工厂；仅接受探测通过的实现。 */
export function setSloppyArgumentsFactory(
  factory: (...args: Value[]) => Value,
): void {
  if (isSloppyArgumentsFactory(factory)) sloppyArgumentsFactory = factory;
}

/**
 * 仅当函数实际暴露 arguments.callee 时才为它安装 caller/arguments 自有属性，
 * 避免污染箭头函数 / 生成器 / 方法等函数对象。
 */
function ensureCalleeProps(calleeValue: Value): void {
  if (
    calleeValue === null ||
    (typeof calleeValue !== "object" && typeof calleeValue !== "function")
  ) {
    return;
  }
  if (!hasOwn.call(calleeValue, "caller")) {
    defineProperty(calleeValue, "caller", {
      value: undefined,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
  if (!hasOwn.call(calleeValue, "arguments")) {
    defineProperty(calleeValue, "arguments", {
      value: undefined,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
}

/**
 * 创建符合规范的 arguments 对象，完全不依赖动态代码执行。
 * strict 分支复用宿主原生 arguments exotic（自带快元素存储与 callee 毒丸）；
 * 非严格分支优先使用产物静态工厂，缺省时用普通对象模拟等价语义。
 */
export function makeArgumentsObject(
  args: Value[],
  strict: boolean,
  mappedCells?: Cell[],
  callee?: Value,
  readOnly = false,
): Value {
  // 编译期证明 arguments 只读时用对象字面量构造：不需要 ensureProperty 级别的
  // 描述符，构造开销从数百纳秒降到几十纳秒；该标记只会在非严格、未映射、
  // 未捕获且所有引用都是属性读取的函数上置位。
  if (
    readOnly &&
    !strict &&
    (mappedCells === undefined || mappedCells.length === 0)
  ) {
    const readOnlyCallee = callee ?? argumentsCalleePlaceholder;
    ensureCalleeProps(readOnlyCallee);
    return createReadOnlyArgumentsObject(args, readOnlyCallee);
  }

  // 无映射非严格分支再抽一条快路径：热路径不移交数组参数、也不做多余的
  // 标签 / 映射检查，直接构造等价对象并返回。
  if (
    !strict &&
    !sloppyArgumentsFactory &&
    (mappedCells === undefined || mappedCells.length === 0)
  ) {
    const fastCallee = callee ?? argumentsCalleePlaceholder;
    ensureCalleeProps(fastCallee);
    return createSloppyArgumentsObject(args, fastCallee);
  }

  const hasMapping =
    !strict && Array.isArray(mappedCells) && mappedCells.length > 0;

  let object: Value;
  let fallbackSloppy = false;
  let calleeValue: Value;
  if (strict) {
    object = reflectApply(createStrictArguments, undefined, args) as Value;
  } else {
    calleeValue = callee ?? argumentsCalleePlaceholder;
    ensureCalleeProps(calleeValue);
    if (sloppyArgumentsFactory) {
      object = reflectApply(sloppyArgumentsFactory, undefined, args) as Value;
    } else {
      // 回退对象已自带 callee 与标签，下面不再重复定义。
      object = createSloppyArgumentsObject(args, calleeValue);
      fallbackSloppy = true;
    }
  }
  if ((strict || hasMapping) && !hasOwn.call(object, symbolToStringTag)) {
    defineProperty(object, symbolToStringTag, TO_STRING_TAG_DESC);
  }
  if (strict && !hasOwn.call(object, "callee")) {
    defineProperty(object, "callee", {
      get() {
        throw new TypeError(
          "'caller', 'callee', and 'arguments' properties may not be accessed on strict mode functions or the arguments objects for calls to them",
        );
      },
      set() {
        throw new TypeError(
          "'caller', 'callee', and 'arguments' properties may not be accessed on strict mode functions or the arguments objects for calls to them",
        );
      },
      enumerable: false,
      configurable: false,
    });
  } else if (!strict && !fallbackSloppy) {
    // 只能用 defineOwnProperty 安装：宿主可能在 Object.prototype 上放了只读
    // 的 callee，普通赋值会沿原型链失败或被 setter 劫持。
    CALLEE_DESC.value = calleeValue!;
    defineProperty(object, "callee", CALLEE_DESC);
  }

  if (!mappedCells || mappedCells.length === 0) return object;

  // 映射参数：索引属性与形参单元格双向联动，直到属性被定义为 accessor /
  // 不可写，或被删除。Proxy 目标对象保留真实的属性描述符，读取时用单元格
  // 的当前值覆盖，从而在不改写每个 STORE_LOCAL 的前提下保持同步。
  const mapping = new Map<number, Cell>();
  for (let i = 0; i < mappedCells.length; i++) mapping.set(i, mappedCells[i]!);
  return new Proxy(object, {
    get(target, prop, receiver) {
      const idx = toArrayIndex(prop);
      if (idx !== undefined) {
        const cell = mapping.get(idx);
        if (cell) return cell.value;
      }
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value) {
      const idx = toArrayIndex(prop);
      if (idx !== undefined) {
        const cell = mapping.get(idx);
        if (cell) {
          cell.value = value;
          return Reflect.set(target, prop, value);
        }
      }
      return Reflect.set(target, prop, value);
    },
    defineProperty(target, prop, desc) {
      const idx = toArrayIndex(prop);
      const cell = idx !== undefined ? mapping.get(idx) : undefined;
      // 映射属性改为不可写但未提供 value 时，规范要求把映射中的当前值
      // 写入目标属性，而不是沿用可能已过期的存储值。
      let effective = desc;
      if (cell && !("value" in desc) && desc.writable === false) {
        effective = { ...desc, value: cell.value };
      }
      if (!Reflect.defineProperty(target, prop, effective)) return false;
      if (cell && idx !== undefined) {
        if ("value" in effective) cell.value = effective.value;
        const final = Reflect.getOwnPropertyDescriptor(target, prop);
        if (
          !final ||
          "get" in final ||
          "set" in final ||
          final.writable === false
        ) {
          mapping.delete(idx);
        }
      }
      return true;
    },
    deleteProperty(target, prop) {
      const deleted = Reflect.deleteProperty(target, prop);
      const idx = toArrayIndex(prop);
      // 删除失败时映射保持不变。
      if (deleted && idx !== undefined) mapping.delete(idx);
      return deleted;
    },
    getOwnPropertyDescriptor(target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (!desc) return undefined;
      const idx = toArrayIndex(prop);
      if (idx !== undefined && "value" in desc) {
        const cell = mapping.get(idx);
        if (cell) return { ...desc, value: cell.value };
      }
      return desc;
    },
    has(target, prop) {
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      return Reflect.ownKeys(target);
    },
    getPrototypeOf(target) {
      return Reflect.getPrototypeOf(target);
    },
    setPrototypeOf(target, proto) {
      return Reflect.setPrototypeOf(target, proto);
    },
    isExtensible(target) {
      return Reflect.isExtensible(target);
    },
    preventExtensions(target) {
      return Reflect.preventExtensions(target);
    },
  });
}

/** ToPrimitive(value, string)：优先 Symbol.toPrimitive，其次 toString / valueOf。 */
function toPrimitiveString(value: Value): Value {
  const exotic = (value as { [Symbol.toPrimitive]?: unknown })[
    Symbol.toPrimitive
  ];
  if (exotic !== undefined && exotic !== null) {
    if (typeof exotic !== "function") {
      throw new TypeError("Symbol.toPrimitive is not a function");
    }
    const result = callHost(exotic, value, ["string"]);
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function")
    ) {
      throw new TypeError("Cannot convert object to primitive value");
    }
    return result;
  }
  const obj = value as Record<string, unknown>;
  const toStringFn = obj["toString"];
  if (typeof toStringFn === "function") {
    const result = callHost(toStringFn, value, []);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      return result;
    }
  }
  const valueOfFn = obj["valueOf"];
  if (typeof valueOfFn === "function") {
    const result = callHost(valueOfFn, value, []);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      return result;
    }
  }
  throw new TypeError("Cannot convert object to primitive value");
}

/**
 * ToPropertyKey：Symbol 直接保留，原始值走 String，对象按 string 优先求原始值。
 * 旧实现借 `Object.defineProperty({}, value, ...)` 让引擎转换键，每次调用都会
 * 分配对象并走属性定义慢路径；计算键频繁的场景（对象字面量 / 属性访问）开销明显。
 */
export function toPropertyKey(value: Value): PropertyKey {
  if (typeof value === "symbol") return value;
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function")
  ) {
    const primitive = toPrimitiveString(value);
    return typeof primitive === "symbol" ? primitive : String(primitive);
  }
  return String(value);
}

/** 由属性键推导 SetFunctionName 名称：Symbol 取 [description]，访问器加前缀。 */
export function functionNameFromKey(key: Value, prefix: number): string {
  let name: string;
  if (typeof key === "symbol") {
    const desc = key.description;
    name = desc === undefined ? "" : "[" + desc + "]";
  } else {
    name = String(key);
  }
  if (prefix === 1) name = "get " + name;
  else if (prefix === 2) name = "set " + name;
  return name;
}

/** ToPrimitive(value, number)：优先 Symbol.toPrimitive，其次 valueOf / toString。 */
function toPrimitiveNumber(value: Value): Value {
  const exotic = (value as { [Symbol.toPrimitive]?: unknown })[
    Symbol.toPrimitive
  ];
  if (exotic !== undefined && exotic !== null) {
    // GetMethod 语义：非 null/undefined 的 Symbol.toPrimitive 必须可调用，否则抛错。
    if (typeof exotic !== "function") {
      throw new TypeError("Symbol.toPrimitive is not a function");
    }
    return assertPrimitive(callHost(exotic, value, ["number"]));
  }
  const obj = value as Record<string, unknown>;
  const valueOfFn = obj["valueOf"];
  if (typeof valueOfFn === "function") {
    const result = callHost(valueOfFn, value, []);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      return result;
    }
  }
  const toStringFn = obj["toString"];
  if (typeof toStringFn === "function") {
    const result = callHost(toStringFn, value, []);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      return result;
    }
  }
  throw new TypeError("Cannot convert object to primitive value");
}

function assertPrimitive(value: Value): Value {
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function")
  ) {
    throw new TypeError("Cannot convert object to primitive value");
  }
  return value;
}

/** ToNumeric：BigInt 保留，其余值按 ToNumber 转换。 */
export function toNumeric(value: Value): number | bigint {
  if (typeof value === "bigint") return value;
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function")
  ) {
    const primitive = toPrimitiveNumber(value);
    return typeof primitive === "bigint" ? primitive : +primitive;
  }
  return +value;
}

/** 按私有 mangled 键读取成员，绕过 Proxy 的 [[Get]] 陷阱（私有访问语义）。 */
export function getPrivateMember(target: Value, key: PropertyKey): Value {
  const receiver = Object(target);
  let owner: object | null = receiver;
  while (owner !== null) {
    const desc = Object.getOwnPropertyDescriptor(owner, key);
    if (desc) {
      if ("value" in desc) return desc.value;
      if (desc.get) return Reflect.apply(desc.get, receiver, []);
      return undefined;
    }
    owner = Object.getPrototypeOf(owner);
  }
  throw new TypeError(
    "Byteveil VM: cannot access private member on non-instance",
  );
}

/**
 * 从品牌对象（原型 / 类句柄）读取私有方法或访问器。
 *
 * 私有元素按规范应装在实例上；本运行时把方法 / 访问器装在原型或类句柄上。
 * 构造器 return override 等情况下实例可能不在原型链上（`super()` 返外部
 * 对象），沿接收者原型链找不到 mangled 键。此时改用帧品牌定位声明位置，
 * 但仍要求接收者持有该品牌，保持 PrivateBrandCheck 语义。
 */
export function readPrivateElementFromBrand(
  brand: Value,
  receiver: Value,
  key: PropertyKey,
): { found: boolean; value?: Value } {
  if (brand === undefined || brand === null) return { found: false };
  const candidates: Value[] = [];
  if (typeof brand === "function") {
    candidates.push(brand);
    const proto = (brand as { prototype?: Value }).prototype;
    if (proto !== undefined) candidates.push(proto);
  } else {
    candidates.push(brand);
  }
  for (let i = 0; i < candidates.length; i++) {
    const owner = candidates[i];
    if (
      owner === null ||
      (typeof owner !== "object" && typeof owner !== "function")
    ) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(owner, key)) continue;
    const expected =
      typeof brand === "function"
        ? owner === brand
          ? brand
          : (brand as { prototype?: Value }).prototype
        : brand;
    if (!hasBrand(receiver, expected)) return { found: false };
    const desc = Object.getOwnPropertyDescriptor(owner as object, key)!;
    if ("value" in desc) return { found: true, value: desc.value };
    if (desc.get) {
      return { found: true, value: Reflect.apply(desc.get, receiver, []) };
    }
    return { found: true, value: undefined };
  }
  return { found: false };
}

export function isHandle(v: Value): v is FunctionHandle {
  // 必须判定自有属性：句柄的标记是可继承的普通属性，若用属性读取，任何以句柄
  // 为原型的对象（new F() 且 F.prototype = 某个函数）都会被误判成句柄，进而沿
  // 原型链读到 functionId 去执行一个不相干的函数。
  return (
    v != null &&
    (typeof v === "function" || typeof v === "object") &&
    Object.hasOwn(v, "__byteveilVM") &&
    (v as { __byteveilVM?: unknown }).__byteveilVM === true
  );
}

// ── 句柄与品牌 ──
// 对象（实例 / 类句柄）→ 品牌列表。核心构造路径与各特性共用，见文件头说明。
export const brands = new WeakMap<object, Value[]>();

/**
 * 显式「无品牌」哨兵：类子树无私有名 / super / 动态计算键时，编译器把该标记
 * 传给运行时，使 pushFrame 不再回退到环境对象或原型，帧 brand 保持 undefined。
 */
export const NO_BRAND = Symbol("byteveil.noBrand");

export function hasBrand(target: Value, brand: Value): boolean {
  if (
    target === null ||
    (typeof target !== "object" && typeof target !== "function")
  ) {
    return false;
  }
  if (brand === undefined) {
    return true;
  }
  const list = brands.get(target as object);
  return !!list && list.indexOf(brand) !== -1;
}

/** 私有 mangled 键判定：编译器 privMethodKey 与运行时兜底共用同一口径。 */
export function isPrivateKeyString(key: unknown): boolean {
  return typeof key === "string" && key.startsWith("__bvP");
}

/**
 * 常量池私有键标志表：下标即常量索引，1 表示该常量是 `__bvP*` 字符串。
 *
 * 分类规则只依赖常量值本身，与去重后的使用点无关；在模块加载期一次性算好，
 * 常量键属性读取热路径即可用 O(1) 表查取代每次 `startsWith`。动态键仍走
 * `isPrivateKeyString`。
 */
const privateKeyFlagsCache = new WeakMap<BytecodeModule, Uint8Array>();

/**
 * `GET_PROPERTY` 的属性读取语义，供索引累加融合与循环计划执行器复用。
 * 顺序与 OP_HANDLERS[24] 一致：null/undefined 检查 → 私有 mangled 成员校验 →
 * [[Get]]（receiver 保留原始值）。
 */
export function readIndexValue(
  frame: VMFrame,
  base: Value,
  key: Value,
  isPrivateKey?: boolean,
): Value {
  if (base === null || base === undefined) {
    throw new TypeError("cannot read property of " + base);
  }
  if (isPrivateKey ?? isPrivateKeyString(key)) {
    const obj = Object(base);
    let owns = Object.prototype.hasOwnProperty.call(obj, key);
    let proto = Object.getPrototypeOf(obj);
    while (!owns && proto !== null) {
      owns = Object.prototype.hasOwnProperty.call(proto, key);
      proto = Object.getPrototypeOf(proto);
    }
    if (!owns) {
      const viaBrand = readPrivateElementFromBrand(frame.brand, base, key);
      if (!viaBrand.found) {
        throw new TypeError(
          "Byteveil VM: cannot access private member on non-instance",
        );
      }
      return viaBrand.value;
    }
    return getPrivateMember(base, key);
  }
  return base[key];
}

/**
 * 属性读取公共实现（与 GET_PROPERTY_LOCAL_DYNAMIC 相同的语义）：
 * 空值检查 → 私有 mangled 成员品牌校验 / 读取 → 普通键控读取（receiver 保留原始值）。
 */
export function readLocalPropertyValue(
  frame: VMFrame,
  obj: Value,
  key: PropertyKey,
): Value {
  if (obj === null || obj === undefined) {
    throw new TypeError("cannot read property of " + obj);
  }
  if (isPrivateKeyString(key)) {
    const boxed = Object(obj);
    let owns = Object.prototype.hasOwnProperty.call(boxed, key);
    let proto = Object.getPrototypeOf(boxed);
    while (!owns && proto !== null) {
      owns = Object.prototype.hasOwnProperty.call(proto, key);
      proto = Object.getPrototypeOf(proto);
    }
    if (!owns) {
      const via = readPrivateElementFromBrand(frame.brand, obj, key);
      if (!via.found) {
        throw new TypeError(
          "Byteveil VM: cannot access private member on non-instance",
        );
      }
      return via.value;
    }
    return getPrivateMember(obj, key);
  }
  return (obj as Record<PropertyKey, Value>)[key];
}

/**
 * 属性写入公共实现（与 SET_PROPERTY 相同的语义）：
 * 空值检查 → 私有 mangled 成员品牌校验 → `Reflect.set(Object(obj), key, value, obj)`，
 * 严格模式写入失败抛 TypeError。
 */
export function writeLocalProperty(
  frame: VMFrame,
  obj: Value,
  key: PropertyKey,
  value: Value,
): void {
  if (obj === null || obj === undefined) {
    throw new TypeError("cannot set property of " + obj);
  }
  if (isPrivateKeyString(key)) {
    const boxed = Object(obj);
    let owns = Object.prototype.hasOwnProperty.call(boxed, key);
    let proto = Object.getPrototypeOf(boxed);
    while (!owns && proto !== null) {
      owns = Object.prototype.hasOwnProperty.call(proto, key);
      proto = Object.getPrototypeOf(proto);
    }
    if (!owns) {
      throw new TypeError(
        "Byteveil VM: cannot access private member on non-instance",
      );
    }
  }
  if (frame.strict && (typeof obj === "object" || typeof obj === "function")) {
    (obj as Record<PropertyKey, Value>)[key] = value;
    return;
  }
  if (!Reflect.set(Object(obj), key, value, obj) && frame.strict) {
    throw new TypeError(
      "Cannot create property '" +
        String(key) +
        "' on " +
        typeof obj +
        " '" +
        String(obj) +
        "'",
    );
  }
}

/**
 * 已确认键不是私有 mangled 键（常量池私有键标志表为 0）时的写入快路径。
 * 与 writeLocalProperty 相同，只是省掉键的字符串前缀检查。
 */
export function writePlainPropertyValue(
  frame: VMFrame,
  obj: Value,
  key: PropertyKey,
  value: Value,
): void {
  if (obj === null || obj === undefined) {
    throw new TypeError("cannot set property of " + obj);
  }
  if (frame.strict && (typeof obj === "object" || typeof obj === "function")) {
    (obj as Record<PropertyKey, Value>)[key] = value;
    return;
  }
  if (!Reflect.set(Object(obj), key, value, obj) && frame.strict) {
    throw new TypeError(
      "Cannot create property '" +
        String(key) +
        "' on " +
        typeof obj +
        " '" +
        String(obj) +
        "'",
    );
  }
}

export function getPrivateKeyFlags(module: BytecodeModule): Uint8Array {
  let flags = privateKeyFlagsCache.get(module);
  if (flags === undefined) {
    const constants = module.constants;
    flags = new Uint8Array(constants.length);
    for (let i = 0; i < constants.length; i++) {
      if (isPrivateKeyString(constants[i])) flags[i] = 1;
    }
    privateKeyFlagsCache.set(module, flags);
  }
  return flags;
}

/** 品牌对象自身上是否装了私有方法 / 访问器（mangled 键）。结果缓存：这段在
 * 每次实例构造时运行，不能每次枚举键。 */
const privateElementCache = new WeakMap<object, boolean>();
function brandHasPrivateElements(brand: object): boolean {
  const cached = privateElementCache.get(brand);
  if (cached !== undefined) return cached;
  let found = false;
  const keys = Reflect.ownKeys(brand);
  for (let i = 0; i < keys.length; i++) {
    if (isPrivateKeyString(keys[i])) {
      found = true;
      break;
    }
  }
  privateElementCache.set(brand, found);
  return found;
}

/** 把类品牌记到对象上。同一品牌重复记录会抛 TypeError，对应规范中
 * PrivateMethodOrAccessorAdd 的重复安装检查。 */
export function addBrand(target: Value, brand: Value): void {
  if (
    target === null ||
    brand === undefined ||
    (typeof target !== "object" && typeof target !== "function")
  ) {
    return;
  }
  const obj = target as object;
  // PrivateMethodOrAccessorAdd：私有方法 / 访问器要装到实例（静态侧是类）
  // 上，不可扩展对象不能新增，必须在登记品牌之前拒绝。
  if (
    (typeof brand === "object" || typeof brand === "function") &&
    !Object.isExtensible(obj) &&
    brandHasPrivateElements(brand as object)
  ) {
    throw new TypeError(
      "Byteveil VM: cannot add private method or accessor to a non-extensible object",
    );
  }
  const list = brands.get(obj);
  if (!list) {
    brands.set(obj, [brand]);
  } else if (list.indexOf(brand) === -1) {
    list.push(brand);
  } else {
    throw new TypeError(
      "Byteveil VM: private method or accessor already installed",
    );
  }
}

export function isClassHandle(v: Value): v is ClassHandle {
  return (
    (typeof v === "function" || typeof v === "object") &&
    v !== null &&
    CLASS_META.has(v)
  );
}

export function callHost(fn: Value, thisArg: Value, args: Value[]): Value {
  if (typeof fn !== "function") {
    throw new TypeError("Byteveil VM: attempt to call a non-function value");
  }
  return Reflect.apply(fn, thisArg, args);
}

export function resolveCell(
  frame: VMFrame,
  depth: number,
  index: number,
): Cell {
  let env: EnvironmentRecord | undefined = frame.environment;
  for (let d = 0; d < depth; d++) {
    env = env ? envParent(env) : undefined;
    if (!env) {
      throw new Error("Byteveil VM: environment depth out of range: " + depth);
    }
  }
  const cell = env[index];
  if (!cell) {
    throw new Error("Byteveil VM: cell index out of range: " + index);
  }
  return cell;
}

/**
 * 异常处理器索引缓存：按 functionId 分桶。
 *
 * 原实现每次异常都线性扫描整张 module.exceptions 表；深调用栈的异常密集型代码
 * 会反复扫描与当前帧无关的条目。索引在首次查找时按需构建（无异常则不付成本），
 * 以 module 为键缓存，module 回收后随之失效。
 */
const handlerBuckets = new WeakMap<
  BytecodeModule,
  Map<number, readonly ExceptionEntry[]>
>();

function getHandlerBucket(
  module: BytecodeModule,
  functionId: number,
): readonly ExceptionEntry[] | undefined {
  let byFn = handlerBuckets.get(module);
  if (byFn === undefined) {
    const building = new Map<number, ExceptionEntry[]>();
    // 下标遍历而非 for...of：这张表是在**用户代码执行中**首次构建的，而用户代码
    // 可以删掉 Array.prototype[Symbol.iterator]。宿主侧一旦依赖迭代器协议，就会
    // 用「module.exceptions is not iterable」替换掉用户本来要抛的异常。
    const entries = module.exceptions;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const list = building.get(entry.functionId);
      if (list === undefined) building.set(entry.functionId, [entry]);
      else list.push(entry);
    }
    byFn = building;
    handlerBuckets.set(module, byFn);
  }
  return byFn.get(functionId);
}

export function findHandler(
  module: BytecodeModule,
  functionId: number,
  ip: number,
  skipCatch = false,
): { handler: number } | undefined {
  const bucket = getHandlerBucket(module, functionId);
  if (bucket === undefined) return undefined;
  for (let i = 0; i < bucket.length; i++) {
    const e = bucket[i]!;
    if (ip >= e.start && ip < e.end) {
      // 完成信号（如生成器 .return()）不能被 JS catch 捕获，只能进入
      // finally / 迭代器关闭等清理处理器。
      if (skipCatch && e.kind === "catch") continue;
      return e;
    }
  }
  return undefined;
}

/** OrdinaryCallBindThis：非严格函数把 null/undefined 换成全局对象，把原始值装箱；
 * 严格函数原样保留。集中在一处，避免各调用入口（invoke / spawn / callSync /
 * 字节码 CALL / 入口帧）各写一份而漏掉装箱或错误地改掉严格函数的 this。 */
export function bindThis(
  flags: number,
  thisArg: Value,
  globals: object,
): Value {
  if ((flags & 2) !== 0) return thisArg;
  if (thisArg === undefined || thisArg === null) return globals;
  if (typeof thisArg !== "object" && typeof thisArg !== "function")
    return Object(thisArg);
  return thisArg;
}

export function isAsync(module: BytecodeModule, fid: number): boolean {
  const fn = module.functions[fid];
  return !!fn && (fn.flags & 1) !== 0;
}

export function isGenerator(module: BytecodeModule, fid: number): boolean {
  const fn = module.functions[fid];
  return !!fn && (fn.flags & 4) !== 0;
}

/**
 * 按 DisposeResources 规范折叠 using 释放异常。
 * completion 为 undefined 表示 body 正常完成：首个释放异常直接成为 completion，
 * 后续异常逐个包成 SuppressedError（completion 永远是最内层 suppressed）。
 */
export function foldDisposeErrors(
  globals: object,
  completion: Value | undefined,
  errors: Value[],
): Value | undefined {
  const SuppressedError = (globals as Record<string, unknown>).SuppressedError;
  let result = completion;
  for (const disposeErr of errors) {
    if (result === undefined) {
      result = disposeErr;
    } else if (typeof SuppressedError === "function") {
      result = Reflect.construct(SuppressedError, [disposeErr, result]);
    }
  }
  return result;
}
