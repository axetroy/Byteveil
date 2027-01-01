/* eslint-disable @typescript-eslint/no-unsafe-function-type, @typescript-eslint/no-explicit-any, eqeqeq */
/**
 * 字节码运行时解释器：Opcode 分发表、帧管理、run / runSync 主循环。
 */

import { BytecodeReader } from "../../bytecode/reader.js";
import type { BytecodeModule } from "../../bytecode/container.js";
import { decodeBitwisePlan } from "../../bytecode/bitwise-plan.js";
import { decodeLoopPlan } from "../../bytecode/loop-plan.js";
import { instructionSize } from "../../bytecode/opcodes.js";
import { BARE_ARRAY_PROTO, createBareArray } from "../bare-array.js";
import { EnvironmentRecord } from "../frame.js";
import { compileBitwisePlan } from "./bitwise-plan-runner.js";
import { compileLoopPlan } from "./loop-plan-runner.js";
import type { Cell } from "../frame.js";
import {
  throwConstAssignError,
  throwInvalidGlobalNameError,
  throwStackUnderflowError,
  throwTdzError,
} from "./errors.js";
import type { OpcodeContext, OpcodeHandler, Value, VMFrame } from "./types.js";
import { CLASS_META } from "./types.js";
import {
  ReturnSignal,
  isDerivedReturn,
  makeDerivedReturn,
} from "./completion.js";
import {
  NO_BRAND,
  NO_NAME,
  addBrand,
  bindThis,
  callHost,
  findHandler,
  foldDisposeErrors,
  isAsync,
  isClassHandle,
  isGenerator,
  isHandle,
  forInKeys,
  functionNameFromKey,
  getPrivateKeyFlags,
  isPrivateKeyString,
  getPrivateMember,
  readPrivateElementFromBrand,
  readIndexValue,
  makeArgumentsObject,
  createOperandStack,
  hasDefaultArrayIterator,
  isUntamperedArrayIterator,
  resolveCell,
  stPop,
  stPush,
  stPushNum,
  stTakeTop,
  stTakeTopArray,
  toIterableArgs,
  toNumeric,
  toPropertyKey,
} from "./helpers.js";

// Runtime 类型仅用于类型标注，运行时通过参数传入，避免循环依赖问题。
import type { Runtime } from "./runtime.js";

/** 宿主全局词法绑定不存在时的哨兵值。 */
const LEXICAL_NOT_FOUND: unique symbol = Symbol("byteveil.lexicalNotFound");

/**
 * 动态代码守卫。
 *
 * 编译期已拒绝引用 `eval` / `Function` 的函数；这里兜住运行期动态取得的入口
 * （如 `globalThis["ev" + "al"]`）。只按内建函数身份判断，`Reflect.apply`
 * 之类的反射路径拦不住；这是已知边界，静态可见的引用由编译期保证。
 */
// 宿主禁止代码生成时 eval 仍存在（调用才失败），因此用 null 而非 undefined 兜底：
// 否则 callee 恰好为 undefined 的正常 TypeError 会被误报成动态代码。
const HOST_EVAL: Value = typeof eval === "function" ? eval : null;
const HOST_FUNCTION: Value = Function;
/** 宿主 realm 的内建 Symbol 构造器：LOAD_WELL_KNOWN_SYMBOL 快路径的守卫基准。 */
const HOST_SYMBOL_CTOR = Symbol;
/** 宿主 realm 的内建 BigInt 构造器：循环不变量 BigInt 调用外提的守卫基准。 */
const HOST_BIGINT = BigInt;
/**
 * 内建 Symbol 上不可变 well-known 属性的值缓存。
 * 规范里这些属性不可写、不可配置；只有拿到这样的描述符才缓存，
 * 缺失或被替换时退回实时属性读取，保持与普通属性读取一致。
 */
const immutableWellKnownSymbols = new Map<string, { value: Value }>();
function readFastWellKnownSymbol(name: string): Value {
  const cached = immutableWellKnownSymbols.get(name);
  if (cached !== undefined) return cached.value;
  const desc = Object.getOwnPropertyDescriptor(HOST_SYMBOL_CTOR, name);
  if (
    desc !== undefined &&
    "value" in desc &&
    desc.writable === false &&
    desc.configurable === false
  ) {
    const entry = { value: desc.value as Value };
    immutableWellKnownSymbols.set(name, entry);
    return entry.value;
  }
  return (HOST_SYMBOL_CTOR as unknown as Record<string, Value>)[name];
}

function assertNoDynamicCode(callee: Value): void {
  if (HOST_EVAL !== null && callee === HOST_EVAL) {
    throw new EvalError("Byteveil VM: eval is not supported");
  }
  if (callee === HOST_FUNCTION) {
    throw new EvalError(
      "Byteveil VM: the Function constructor is not supported",
    );
  }
}

/**
 * super() / super.x 的「home 所属对象」。
 *
 * 规范里 super 的基对象是 GetSuperBase() = GetPrototypeOf(HomeObject)，而 super()
 * 的构造器是 GetSuperConstructor() = GetPrototypeOf(activeFunction)。两者都必须
 * 现算：`Object.setPrototypeOf(C, X)` 之后要立刻可见。
 *
 * - 派生构造器帧：activeFunction 是类句柄本身（frame.callee）。
 * - 箭头函数帧：用创建时捕获的所属函数句柄（__bvSuperOwner），因为箭头自己
 *   没有 [[Prototype]] 语义、也没有 home。
 * - 其它（方法帧）调用 super() 属语法错误，不提供。
 */
function superOwnerOf(frame: VMFrame): Value {
  const callee = frame.callee as
    { __bvSuperOwner?: Value; __byteveilVM?: boolean } | undefined;
  if (frame.isArrow) return callee?.__bvSuperOwner;
  if (frame.isConstruct === true) return callee;
  return undefined;
}

/**
 * 解析全局读写时应使用的 receiver。
 *
 * 产物把 VM 的 globals 建成 `Object.create(globalThis)`：桥接绑定是它的自有
 * 属性，其它全局名沿原型链落到真正的全局对象。
 *
 * - 若 key 是 globals 的自有属性（如桥接绑定），receiver 应为 globals 本身，
 *   这样数据属性的读写都落在 globals 上，读写自洽；
 * - 若 key 不是 globals 自有属性（如浏览器的 `window` / `location` 这类
 *   [LegacyUnforgeable] accessor），receiver 应为原型链上真正持有该属性的
 *   对象（即 globalThis），否则原生 accessor 拿到错误的 this 会抛
 *   "Illegal invocation"。
 *
 * `cachedReceiver` 是构造时沿原型链识别出的 globalThis（找不到时回落为 globals）。
 */
export function resolveGlobalReceiver(
  globals: object,
  key: PropertyKey,
  cachedReceiver: object,
): object {
  if (Object.hasOwn(globals, key)) return globals;
  return cachedReceiver;
}

/** SetFunctionName：只覆盖无自有 name 或自动生成（writable=false）的 name。 */
const VM_NAME_DESC = {
  value: "",
  writable: false,
  enumerable: false,
  configurable: true,
};
function applyFunctionName(fn: Value, name: string): void {
  if (typeof fn !== "function") return;
  if ((fn as { __byteveilVM?: unknown }).__byteveilVM === true) {
    // 编译器只在刚创建、尚未暴露给用户代码的 VM 函数句柄上发出命名指令，
    // 其 name 必然是包装器生成的只读自动名，无需先读描述符再覆盖。
    VM_NAME_DESC.value = name;
    Object.defineProperty(fn, "name", VM_NAME_DESC);
    return;
  }
  const desc = Object.getOwnPropertyDescriptor(fn, "name");
  if (desc === undefined || desc.writable === false) {
    Object.defineProperty(fn, "name", {
      value: name,
      enumerable: false,
      configurable: true,
    });
  }
}

/** 原生展开构造宿主数组，保留自定义迭代器、空洞与异常关闭语义。 */
function spreadToArray(iterable: Value): Value[] {
  return [...iterable];
}

/**
 * 按成对 key/value 建普通对象。
 *
 * `Object.defineProperty` 每条属性都要分配描述符并走引擎慢路径；静态对象字面量
 * 常见只有少量属性，直接用计算键字面量一次性创建，由引擎按 CreateDataProperty
 * 语义写入（不会触发原型 setter，也不受 `__proto__` 影响）。属性较多时保持原
 * defineProperty 循环，控制代码体积。
 */
function makeObjectFromPairs(items: Value[]): Record<PropertyKey, Value> {
  switch (items.length) {
    case 0:
      return {};
    case 2:
      return { [items[0] as PropertyKey]: items[1]! };
    case 4:
      return {
        [items[0] as PropertyKey]: items[1]!,
        [items[2] as PropertyKey]: items[3]!,
      };
    case 6:
      return {
        [items[0] as PropertyKey]: items[1]!,
        [items[2] as PropertyKey]: items[3]!,
        [items[4] as PropertyKey]: items[5]!,
      };
    case 8:
      return {
        [items[0] as PropertyKey]: items[1]!,
        [items[2] as PropertyKey]: items[3]!,
        [items[4] as PropertyKey]: items[5]!,
        [items[6] as PropertyKey]: items[7]!,
      };
  }
  const obj: Record<PropertyKey, Value> = {};
  for (let i = 0; i < items.length; i += 2) {
    Object.defineProperty(obj, items[i] as PropertyKey, {
      value: items[i + 1],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return obj;
}

/** CopyDataProperties：复制 source 的自有可枚举属性到 target。 */
function copyDataPropertiesTo(target: Value, source: Value): void {
  if (source === null || source === undefined) return;
  const from = Object(source);
  const keys = Reflect.ownKeys(from);
  const out = Object(target) as Record<PropertyKey, Value>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const desc = Reflect.getOwnPropertyDescriptor(from, key);
    if (desc === undefined || desc.enumerable !== true) continue;
    Object.defineProperty(out, key, {
      value: Reflect.get(from, key),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
}

/** 属性比较的操作符编号：用数值分派取代字符串逐项比较。 */
const CMP_LT = 0;
const CMP_GT = 1;
const CMP_LE = 2;
const CMP_GE = 3;
const CMP_SE = 4;
const CMP_SNE = 5;
const CMP_EQ = 6;
const CMP_NE = 7;

/**
 * 属性比较 + 条件跳转的公共实现：读两个槽（TDZ）→ 读常量键属性（含 getter /
 * 私有校验）→ 用 JS 原生运算符比较。返回 true 表示比较为真（不跳转）。
 *
 * 该函数未被 V8 内联进 step（内联预算），所以把字符串 switch 换成数值、
 * 并给普通键加一条键控读取快路径，缩小函数体并避免每次走 readIndexValue
 * 的私有键 / 基对象检查。
 */
function compareLocalProp(
  privateKeyFlags: Uint8Array,
  module: BytecodeModule,
  frame: VMFrame,
  first: Cell,
  second: Cell,
  keyIndex: number,
  operator: number,
): boolean {
  if (!first.initialized || !second.initialized) {
    throwTdzError();
  }
  const base = second.value;
  const key = module.constants[keyIndex] as PropertyKey;
  const isPrivateKey = privateKeyFlags[keyIndex] === 1;
  // 快路径：非私有字符串键、非 null/undefined 基对象，直接键控读取即可；
  // `base[key]` 与 readIndexValue 的 ToObject + 原始值 receiver 语义逐位等价。
  const prop =
    !isPrivateKey && base != null
      ? (base as Record<PropertyKey, Value>)[key]
      : readIndexValue(frame, base, key, isPrivateKey);
  const l = first.value;
  switch (operator) {
    case CMP_LT:
      return (l as number) < (prop as number);
    case CMP_GT:
      return (l as number) > (prop as number);
    case CMP_LE:
      return (l as number) <= (prop as number);
    case CMP_GE:
      return (l as number) >= (prop as number);
    case CMP_SE:
      return l === prop;
    case CMP_SNE:
      return l !== prop;
    case CMP_EQ:
      return l == prop;
    default:
      return l != prop;
  }
}

/**
 * 当前帧的 this 是否已经绑定（[[thisBindingStatus]] === "initialized"）。
 * 构造器帧看自己的 constructResult；箭头函数看词法外层的派生构造器帧，
 * 若该构造器已经返回（箭头逃逸后调用），this 必然已绑定。
 */
function superThisInitialized(frame: VMFrame, frames: VMFrame[]): boolean {
  if (!frame.isArrow) {
    const box = frame.superThisBox;
    if (box !== undefined) return box.initialized;
    return frame.derived === true && frame.constructResult !== undefined;
  }
  // 箭头函数没有自己的 this 绑定状态：读创建时捕获的构造器盒子。
  const captured = (
    frame.callee as { __bvSuperThisBox?: { initialized: boolean } } | undefined
  )?.__bvSuperThisBox;
  if (captured !== undefined) return captured.initialized;
  for (let ai = frames.length - 2; ai >= 0; ai--) {
    const ancestor = frames[ai]!;
    if (ancestor.derived) {
      const box = ancestor.superThisBox;
      return box !== undefined
        ? box.initialized
        : ancestor.constructResult !== undefined;
    }
    if (!ancestor.isArrow) break;
  }
  return true;
}

/** 记录 this 已绑定（BindThisValue 成功）：派生构造器与捕获其环境的箭头共享。 */
function markThisInitialized(frame: VMFrame): void {
  const box = frame.superThisBox;
  if (box !== undefined) {
    box.initialized = true;
  }
}

/**
 * 本次 super() 绑定的是哪个帧的 this。
 *
 * 派生构造器帧就是它自己；箭头函数没有自己的 this，绑定的是创建时所属的
 * 派生构造器帧 —— 该帧可能被任意调用帧隔开（例如箭头逃逸后由迭代器的
 * return() 调用），因此只能从共享盒子的回指取，不能沿栈帧上溯。
 */
function superBindTarget(frame: VMFrame): VMFrame | undefined {
  if (frame.derived) return frame;
  return frame.superThisBox?.frame;
}

/**
 * super() 压入的父构造器帧返回：BindThisValue 成功。
 *
 * 把实例回写到派生构造器帧的 constructResult（父帧无显式返回值时据此判定
 * "已调用 super()"，super 属性访问也据此判定 this 已可用），并标记 this 已绑定。
 * 只有 fromSuperCall 为真的帧才会触发：派生构造器体内任意函数（例如 for-of
 * 的 next()）返回时也回到同一帧，若一并标记就会把 this 误判为已绑定，导致
 * 之后的 super() 被当成二次调用抛 ReferenceError。
 */
function applySuperCallBind(
  finished: VMFrame,
  resuming: VMFrame,
  rv: Value,
): void {
  if (finished.fromSuperCall !== true) return;
  const bind = superBindTarget(resuming);
  if (bind !== undefined && bind.constructResult === undefined) {
    bind.constructResult = rv;
    markThisInitialized(bind);
  }
}

/** 记录「父构造器返回后再抛 ReferenceError」：二次 super() 的 BindThisValue 失败。 */
function markPendingSuperError(frame: VMFrame): void {
  frame.pendingSuperError = true;
}

function throwPendingSuperErrorIfAny(frame: VMFrame): void {
  if (frame.pendingSuperError !== true) return;
  frame.pendingSuperError = false;
  throw new ReferenceError(
    "Byteveil VM: super() called after this was initialized",
  );
}

/** 按 opcode 索引的核心处理器表。未定义的索引留空，由原 switch / 特性表覆盖。 */
const OP_HANDLERS: (OpcodeHandler | undefined)[] = [];

/** 导出给 Runtime 合并成单一密集分发表，避免每次分发做两次表查找。 */
export const CORE_OPCODE_HANDLERS = OP_HANDLERS;

// ── 表驱动 Opcode 处理器 ──
// 按 opcode 索引，由 run()/runSync() 的 default 分支调用。
//
// 不变量：本表只登记「未内联进主循环 switch」的 opcode。内联 switch 先于
// default 分支生效，若此处重复登记同一个 opcode，那份处理器永远不会执行
// （曾存在 21 个这样的死条目）。由 interpreter-dispatch.test.ts 守护此不变量。
//
// 涉及 yield 的 opcode（42, 61, 71, 74）无法用处理器表达（需要函数本身是
// 生成器），因此留在 switch 的嵌套分支中，也不在本表登记。

OP_HANDLERS[20] = (ctx) => {
  {
    // SET_GLOBAL_VAR：全局代码的顶层 var / 函数绑定写入同步到全局属性。
    const n166 = ctx.module.constants[ctx.reader.readOperand()];
    if (typeof n166 !== "string") {
      throwInvalidGlobalNameError();
    }
    Reflect.set(
      ctx.rt.globals,
      n166,
      stPop(ctx.frame),
      resolveGlobalReceiver(ctx.rt.globals, n166, ctx.rt.globalReceiver),
    );
  }
};

// RESOLVE_GLOBAL：判断名字是否可解析为全局绑定。
// 除全局属性外，还要看 realm 的全局词法环境（宿主脚本声明的顶层 let / const
// 不在全局对象上），否则严格模式赋值会把这类绑定误判为未声明。
OP_HANDLERS[22] = (ctx) => {
  const name144 = ctx.module.constants[ctx.reader.readOperand()];
  if (typeof name144 !== "string") {
    throwInvalidGlobalNameError();
  }
  const found144 =
    name144 in ctx.rt.globals ||
    (ctx.rt.nameToFunc !== undefined &&
      Object.hasOwn(ctx.rt.nameToFunc, name144)) ||
    isHostLexical(ctx.rt, name144);
  stPush(ctx.frame, found144);
};

// DELETE_GLOBAL：删除全局名对应的绑定，压入删除结果。
//
// `delete name`（适配未解析名）按 ResolveBinding 语义：命中全局词法绑定（本 realm
// 脚本的顶层 let / const / class，或宿主脚本声明、只存在于 realm 全局词法环境的
// 绑定）时引用基是环境记录而不是全局属性，[[Delete]] 返回 false；属性删除会错成
// true 并留下绑定。其余名字才对全局对象做真正的属性删除。
OP_HANDLERS[198] = (ctx) => {
  const name = ctx.module.constants[ctx.reader.readOperand()];
  if (typeof name !== "string") {
    throwInvalidGlobalNameError();
  }
  const lex = lookupGlobalLex(ctx.rt);
  // 全局词法绑定，以及不在全局对象上的名字（入口函数名、宿主脚本的顶层词法
  // 绑定）：引用基是环境记录，删除恒为 false。查找顺序与 LOAD_GLOBAL 一致。
  const globals = ctx.rt.globals as Record<string, unknown>;
  const isBinding =
    lex?.has(name) === true ||
    (!(name in globals) &&
      ((ctx.rt.nameToFunc !== undefined &&
        Object.hasOwn(ctx.rt.nameToFunc, name)) ||
        isHostLexical(ctx.rt, name)));
  if (isBinding) {
    stPush(ctx.frame, false);
    return;
  }
  // 全局对象可能是 `Object.create(globalThis)`（桥接产物），沿原型链找到真正
  // 持有该属性的对象再删除，否则会「删掉空气」并错报 true。
  let owner: object | null = globals;
  while (owner !== null && !Object.hasOwn(owner, name)) {
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  stPush(ctx.frame, Reflect.deleteProperty(owner ?? globals, name));
};

// SET_GLOBAL_REFERENCE：写入全局名并压回值。
// 名字在全局对象上时走属性写入（保留 setter / 只读语义）；否则若 realm 的全局
// 词法环境里有同名绑定，就写入那个绑定。宿主脚本（如 Test262 harness）的顶层
// let / const 只存在于全局词法环境，按规范赋值必须更新它而不是新建全局属性。
OP_HANDLERS[23] = (ctx) => {
  const name145 = ctx.module.constants[ctx.reader.readOperand()];
  if (typeof name145 !== "string") {
    throwInvalidGlobalNameError();
  }
  const value145 = stPop(ctx.frame);
  const globals145 = ctx.rt.globals;
  // 全局对象上有同名属性时按属性写入（保留 setter / 只读语义）。
  const receiver145 = resolveGlobalReceiver(
    globals145,
    name145,
    ctx.rt.globalReceiver,
  );
  if (name145 in globals145) {
    if (
      !Reflect.set(globals145, name145, value145, receiver145) &&
      ctx.frame.strict
    ) {
      throw new TypeError(
        "Cannot assign to read only property " + name145 + " of global object",
      );
    }
  } else if (isHostLexical(ctx.rt, name145)) {
    writeHostLexical(ctx.rt, name145, value145);
  } else if (
    !Reflect.set(globals145, name145, value145, receiver145) &&
    ctx.frame.strict
  ) {
    throw new TypeError(
      "Cannot assign to read only property " + name145 + " of global object",
    );
  }
  stPush(ctx.frame, value145);
};

/**
 * realm 全局词法环境的存储键。
 *
 * 用 `Symbol.for` 而不是模块级 WeakMap：同一 realm 里可能跑多个运行时实例
 * （测试运行器把每段脚本编译成独立产物，各自内联一份运行时），但按规范全局
 * 词法环境属于 realm，必须跨实例共享。
 */
const GLOBAL_LEX_KEY: symbol = Symbol.for("byteveil.realm.globalLex");
/**
 * 全局词法环境的版本号属性键（挂在共享 Map 对象上）。
 *
 * 每次 `DECLARE_GLOBAL_LEXICAL` 登记新绑定就递增；`LOAD_ENTRY_FUNC` 用它判断
 * 「入口名未被词法遮蔽」的缓存是否仍然有效，避免每次读取都做 Map 哈希查找。
 */
const GLOBAL_LEX_VERSION: symbol = Symbol.for(
  "byteveil.realm.globalLexVersion",
);

/** 读取 realm 的全局词法环境；该 realm 尚未创建时返回 undefined（不建属性）。 */
function lookupGlobalLex(rt: Runtime): Map<string, Cell> | undefined {
  // 每次都回查全局对象：同一 realm 里另一个运行时实例可能刚创建词法环境，
  // 缓存「不存在」会让本实例永远看不到它。
  const existing = (rt.globals as Record<symbol, unknown>)[GLOBAL_LEX_KEY];
  const lex =
    existing instanceof Map ? (existing as Map<string, Cell>) : undefined;
  rt.globalLexCache = lex ?? null;
  return lex;
}

/** 取（必要时创建）realm 的全局词法环境。 */
function ensureGlobalLex(rt: Runtime): Map<string, Cell> {
  const existing = lookupGlobalLex(rt);
  if (existing !== undefined) return existing;
  const created = new Map<string, Cell>();
  // 共享 Map 自带的版本号：跨运行时实例可见，新增词法绑定时递增。
  (created as unknown as Record<symbol, number>)[GLOBAL_LEX_VERSION] = 0;
  try {
    // 不可枚举、不可写、不可配置：对用户代码不可见，也不会被 for-in 枚举到。
    // 全局对象已被 preventExtensions 时无法挂载，退回本实例私有（跨脚本共享
    // 失效，但不会因为宿主限制而让脚本无法运行）。
    Object.defineProperty(rt.globals, GLOBAL_LEX_KEY, {
      value: created,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  } catch {
    // 忽略：退化成本实例独占。
  }
  rt.globalLexCache = created;
  return created;
}

/**
 * CreateGlobalVarBinding：在全局对象上创建 / 收紧 var 绑定对应的属性。
 *
 * - 属性不存在（按自有属性判断，原型链上的同名属性不算）：创建不可配置的数据
 *   属性，值按宿主词法绑定播种（宿主的 realm 内建在宿主侧可能不可见，直接定义
 *   undefined 会让 `var eval` 把 eval 抹掉）。
 *   必须是自有属性判断：像 `var __proto__ = 2` 这样的声明不能被 Object.prototype
 *   上继承来的 `__proto__` 访问器拦下，否则会漏建自有属性。
 * - 属性已存在且可配置：收紧为不可配置。只传 configurable 的部分 defineProperty
 *   会抹掉属性值，必须完整重建描述符。
 * - 同名全局词法绑定（let / const / class）已存在时抛 SyntaxError：规范里
 *   HasVarDeclaration / HasLexicalDeclaration 都会拦下这种冲突。
 */
function declareGlobalVar(rt: Runtime, name: string): void {
  if (lookupGlobalLex(rt)?.has(name) === true) {
    throw new SyntaxError(`Identifier '${name}' has already been declared`);
  }
  const globals = rt.globals as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(globals, name)) {
    if (!Object.isExtensible(globals)) {
      throw new TypeError(
        "Cannot declare global property on a non-extensible object",
      );
    }
    let seeded: Value = undefined;
    const lx = readHostLexical(rt, name);
    if (lx !== LEXICAL_NOT_FOUND) seeded = lx as Value;
    Object.defineProperty(globals, name, {
      value: seeded,
      writable: true,
      enumerable: true,
      configurable: false,
    });
    return;
  }
  const desc = Object.getOwnPropertyDescriptor(globals, name);
  if (desc?.configurable !== true) return;
  Object.defineProperty(
    globals,
    name,
    "value" in desc
      ? {
          value: desc.value,
          writable: desc.writable,
          enumerable: desc.enumerable,
          configurable: false,
        }
      : {
          get: desc.get,
          set: desc.set,
          enumerable: desc.enumerable,
          configurable: false,
        },
  );
}

// DECLARE_GLOBAL_VAR：全局代码的顶层 var / 函数声明（不可配置绑定）。
OP_HANDLERS[19] = (ctx) => {
  {
    const n142 = ctx.module.constants[ctx.reader.readOperand()];
    if (typeof n142 !== "string") {
      throwInvalidGlobalNameError();
    }
    declareGlobalVar(ctx.rt, n142);
  }
};

OP_HANDLERS[18] = (ctx) => {
  {
    const tn = stPop(ctx.frame);
    // 全局词法绑定优先；未初始化（TDZ）时 `typeof` 同样抛 ReferenceError。
    const lex18 = lookupGlobalLex(ctx.rt);
    if (lex18 !== undefined) {
      const cell18 = lex18.get(String(tn));
      if (cell18 !== undefined) {
        if (!cell18.initialized) {
          throwTdzError();
        }
        stPush(ctx.frame, typeof cell18.value);
        return;
      }
    }
    if (ctx.rt.nameToFunc && Object.hasOwn(ctx.rt.nameToFunc, tn)) {
      stPush(ctx.frame, "function");
    } else if (tn in ctx.rt.globals) {
      stPush(
        ctx.frame,
        typeof Reflect.get(
          ctx.rt.globals,
          tn,
          resolveGlobalReceiver(ctx.rt.globals, tn, ctx.rt.globalReceiver),
        ),
      );
    } else {
      const lx18 = readHostLexical(ctx.rt, String(tn));
      stPush(ctx.frame, lx18 === LEXICAL_NOT_FOUND ? "undefined" : typeof lx18);
    }
  }
};

/**
 * DECLARE_GLOBAL_LEXICAL：把脚本顶层的 let / const / class 绑定登记到 realm 的
 * 全局词法环境。
 *
 * 操作数：名字常量索引 + 槽位。槽位单元此刻仍处于未初始化状态（TDZ），值由
 * 声明语句的初始化写入；同名重声明、或与不可配置的全局属性（var / 内建）冲突
 * 时在入口抛 SyntaxError —— 规范要求在任何语句执行之前完成这些检查。
 */
OP_HANDLERS[21] = (ctx) => {
  {
    const n173 = ctx.module.constants[ctx.reader.readOperand()];
    const slot173 = ctx.reader.readOperand();
    if (typeof n173 !== "string") {
      throwInvalidGlobalNameError();
    }
    const lex173 = ensureGlobalLex(ctx.rt);
    if (lex173.has(n173)) {
      throw new SyntaxError(`Identifier '${n173}' has already been declared`);
    }
    const desc173 = Object.getOwnPropertyDescriptor(ctx.rt.globals, n173);
    if (desc173 !== undefined && desc173.configurable === false) {
      throw new SyntaxError(`Identifier '${n173}' has already been declared`);
    }
    const cell173 = resolveCell(ctx.frame, 0, slot173);
    cell173.tdz = true;
    cell173.initialized = false;
    lex173.set(n173, cell173);
    // 新绑定可能遮蔽入口函数名，递增共享版本号使各运行时的遮蔽缓存失效。
    const versionView173 = lex173 as unknown as Record<symbol, number>;
    const version173 = versionView173[GLOBAL_LEX_VERSION];
    if (typeof version173 === "number") {
      versionView173[GLOBAL_LEX_VERSION] = version173 + 1;
    }
  }
};

OP_HANDLERS[101] = (ctx) => {
  {
    stPush(ctx.frame, ctx.rt.__byteveilDynamicHome);
  }
};

OP_HANDLERS[136] = (ctx) => {
  // 先按 GetValue 顺序检查 base，再转换键：base 为 null/undefined 时抛
  // TypeError 的优先级高于 key 的 ToPropertyKey 副作用。
  const key = stPop(ctx.frame);
  const base = stPop(ctx.frame);
  if (base === null || base === undefined) {
    throw new TypeError("cannot read property of " + base);
  }
  stPush(ctx.frame, toPropertyKey(key));
};

OP_HANDLERS[111] = (ctx) => {
  {
    const cr111 = stPop(ctx.frame);
    ctx.frame.constructResult = cr111;
    if (ctx.frame.derived && ctx.frame.brand !== undefined) {
      addBrand(cr111, ctx.frame.brand);
    }
  }
};

OP_HANDLERS[112] = (ctx) => {
  {
    const csargs = stPop(ctx.frame);
    const csfn = stPop(ctx.frame);
    stPush(
      ctx.frame,
      Reflect.construct(csfn, csargs, ctx.frame.newTarget || csfn),
    );
  }
};

OP_HANDLERS[13] = (ctx) => {
  {
    // REFRESH_BINDING：为 let/const 循环变量换一个新 Cell，并让当前帧
    // 指向一张新的环境记录；此前创建的闭包仍持有旧记录，从而各自捕获
    // 本轮迭代的绑定值（for-of / for-in 的 per-iteration binding）。
    const idx = ctx.reader.readOperand();
    const oldEnv = ctx.frame.environment;
    const oldCell = oldEnv[idx];
    // 环境记录是裸数组（见 createBareArray），没有 slice 可用，手动复制；
    // 末尾那一格（外层环境）随整段复制一起带走，不必单独传。
    const newEnv = new EnvironmentRecord(undefined, oldEnv.length - 1);
    for (let i = 0; i < oldEnv.length; i++) newEnv[i] = oldEnv[i]!;
    // 同 pushFrame：原型链上没有数字属性，直接赋值不会被用户 setter 拦截。
    newEnv[idx] = {
      value: oldCell ? oldCell.value : undefined,
      initialized: oldCell ? oldCell.initialized : false,
      constant: oldCell?.constant,
      tdz: oldCell?.tdz,
      fnNameBinding: oldCell?.fnNameBinding,
    };
    ctx.frame.environment = newEnv;
  }
};

OP_HANDLERS[78] = (ctx) => {
  throw stPop(ctx.frame);
};

OP_HANDLERS[79] = (ctx) => {
  ctx.returnValue = undefined;
  return "return";
};

OP_HANDLERS[43] = (ctx) => {
  {
    const r43 = stPop(ctx.frame);
    const l43 = stPop(ctx.frame);
    stPush(ctx.frame, l43 % r43);
  }
};

OP_HANDLERS[59] = (ctx) => {
  {
    const r59 = stPop(ctx.frame);
    const l59 = stPop(ctx.frame);
    stPush(ctx.frame, l59 ** r59);
  }
};

OP_HANDLERS[91] = (ctx) => {
  stPush(ctx.frame, ctx.frame.thisValue);
};

// ARRAY_PUSH：以 arr.length 为键把栈顶值定义为自有数据属性：[arr, value] → []。
// 走 CreateDataProperty（数组字面量 / 展开语义）：不触发 Array.prototype
// 上的索引 setter，数组自身的 length 自动推进。
OP_HANDLERS[35] = (ctx) => {
  const value = stPop(ctx.frame);
  const arr = stPop(ctx.frame) as unknown[];
  if (Object.getPrototypeOf(arr) === BARE_ARRAY_PROTO) {
    // 内部构建期的裸数组：原型链无数字属性，直接下标写入不触发 setter。
    arr[arr.length] = value;
    return;
  }
  Object.defineProperty(Object(arr), arr.length, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};

OP_HANDLERS[44] = (ctx) => {
  stPush(ctx.frame, typeof stPop(ctx.frame));
};

OP_HANDLERS[45] = (ctx) => {
  stPop(ctx.frame);
  stPush(ctx.frame, undefined);
};

OP_HANDLERS[10] = (ctx) => {
  {
    const d10 = ctx.reader.readOperand();
    const s10 = ctx.reader.readOperand();
    const c10 = resolveCell(ctx.frame, d10, s10);
    if (!c10.initialized) {
      throwTdzError();
    }
    stPush(ctx.frame, c10.value);
  }
};

OP_HANDLERS[11] = (ctx) => {
  {
    const d11 = ctx.reader.readOperand();
    const s11 = ctx.reader.readOperand();
    const c11 = resolveCell(ctx.frame, d11, s11);
    if (c11.constant === true) {
      throwConstAssignError();
    }
    // 命名函数表达式名称绑定：严格模式抛 TypeError，非严格静默忽略。
    if (c11.fnNameBinding === true) {
      const v11 = stPop(ctx.frame);
      if (ctx.frame.strict) {
        throwConstAssignError();
      }
      void v11;
      return;
    }
    if (c11.tdz === true && !c11.initialized) {
      throwTdzError();
    }
    c11.value = stPop(ctx.frame);
    c11.initialized = true;
  }
};

OP_HANDLERS[83] = (ctx) => {
  {
    const f83 = ctx.reader.readOperand();
    const isArrow83 = (ctx.module.functions[f83]!.flags & 8) !== 0;
    const handle83 = ctx.rt.makeFunction(
      f83,
      ctx.frame.environment,
      isArrow83 ? ctx.frame.homeObject : undefined,
      ctx.frame.brand,
    );
    // 箭头函数的 super() 属于创建它的方法/构造器：把所属函数句柄随闭包带走，
    // 否则逃逸后调用时拿不到 GetSuperConstructor() 需要的那条原型链。
    if (isArrow83) {
      const owner83 =
        ctx.frame.isConstruct === true
          ? ctx.frame.callee
          : ((ctx.frame.callee as { __bvSuperOwner?: Value } | undefined)
              ?.__bvSuperOwner ?? ctx.frame.callee);
      if (owner83 !== undefined) {
        (handle83 as { __bvSuperOwner?: Value }).__bvSuperOwner = owner83;
      }
      const box83 =
        ctx.frame.superThisBox ??
        (
          ctx.frame.callee as
            { __bvSuperThisBox?: { initialized: boolean } } | undefined
        )?.__bvSuperThisBox;
      if (box83 !== undefined) {
        (
          handle83 as { __bvSuperThisBox?: { initialized: boolean } }
        ).__bvSuperThisBox = box83;
      }
    }
    stPush(ctx.frame, handle83);
  }
};

// COPY_DATA_PROPERTIES_EXCLUDED：CopyDataProperties(target = {}, source, excludedNames)。
// 规范顺序是「先 [[OwnPropertyKeys]]，再按列表顺序只对未被排除的键取
// [[GetOwnProperty]]」。被排除的键不触发 gopd / Get，所以不能用
// Object.assign 再 delete 的方式实现（Proxy 上陷阱次数与顺序都会错）。
OP_HANDLERS[36] = (ctx) => {
  {
    const count171 = ctx.reader.readOperand();
    const excluded171 = stTakeTop(ctx.frame, count171);
    const source171 = stPop(ctx.frame);
    const target171: Record<PropertyKey, Value> = {};
    if (source171 !== null && source171 !== undefined) {
      const from171 = Object(source171);
      const keys171 = Reflect.ownKeys(from171);
      // 排除名多时建 Set 做 O(1) 判定：原先对每个自有键线性扫描全部排除名，
      // 剩余解构属性一多就退化成 O(K×E)。只在排除名超过小阈值时才付建表成本。
      // Set 只用于「是否排除」判定，不影响下面先 ownKeys、再按序 gopd/Get 的陷阱顺序。
      // stTakeTop 在数量 > 4 时返回裸数组（不可迭代），不能直接传给 Set 构造器。
      const excludedSet =
        excluded171.length > 4 ? new Set<PropertyKey>() : undefined;
      if (excludedSet !== undefined) {
        for (let i = 0; i < excluded171.length; i++) {
          excludedSet.add(excluded171[i]!);
        }
      }
      for (let i = 0; i < keys171.length; i++) {
        const key171 = keys171[i]!;
        if (
          excludedSet !== undefined
            ? excludedSet.has(key171)
            : excluded171.includes(key171)
        ) {
          continue;
        }
        const desc171 = Reflect.getOwnPropertyDescriptor(from171, key171);
        if (desc171 === undefined || desc171.enumerable !== true) continue;
        // Get + CreateDataProperty：绕过 target 原型上的 setter，按数据属性写入。
        Object.defineProperty(target171, key171, {
          value: Reflect.get(from171, key171),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
    stPush(ctx.frame, target171);
  }
};

OP_HANDLERS[84] = (ctx) => {
  {
    const rs = ctx.reader.readOperand();
    // args 可能不是真数组（≤4 个是字面量数组，更多是裸数组，见 stTakeTop），
    // 先转成真数组再切。
    const args = toIterableArgs(ctx.frame.args);
    stPush(ctx.frame, args.slice(rs));
  }
};

OP_HANDLERS[105] = (ctx) => {
  {
    const cc = ctx.reader.readOperand();
    const cargs = stTakeTop(ctx.frame, cc);
    const ccallee = stPop(ctx.frame);
    if (isClassHandle(ccallee)) {
      const cmeta = CLASS_META.get(ccallee)!;
      const inst = Object.create(ccallee.prototype);
      const home = Object.getPrototypeOf(ccallee.prototype);
      // 无品牌类：构造帧不传实例品牌，避免 INIT_BRAND / SET_CONSTRUCT_RESULT
      // 或品牌回退路径触发任何 WeakMap 写入。
      const ctorBrand = cmeta.noBrand === true ? NO_BRAND : ccallee.prototype;
      if (cmeta.ctor !== NO_NAME) {
        if (isAsync(ctx.module, cmeta.ctor)) {
          stPush(
            ctx.frame,
            ctx.rt.spawn(
              cmeta.ctor,
              cargs,
              inst,
              cmeta.ctorEnv,
              home,
              ccallee,
              ctorBrand,
            ),
          );
        } else {
          pushFrame(
            ctx.frames,
            ctx.module,
            cmeta.ctor,
            inst,
            cargs,
            cmeta.ctorEnv,
            home,
            ccallee,
            undefined,
            undefined,
            ctorBrand,
            ccallee,
          );
          const ctorFrame = ctx.frames[ctx.frames.length - 1]!;
          ctorFrame.isConstruct = true;
          ctorFrame.constructResult =
            (ctx.module.functions[cmeta.ctor]!.flags & 16) !== 0
              ? undefined
              : inst;
        }
      } else if (cmeta.superCtor !== undefined) {
        const sp = cmeta.superCtor;
        if (isClassHandle(sp) && CLASS_META.get(sp)!.ctor !== NO_NAME) {
          const spmeta = CLASS_META.get(sp)!;
          const sphome = Object.getPrototypeOf(sp.prototype);
          const sres = ctx.rt.callSync(
            spmeta.ctor,
            spmeta.ctorEnv,
            inst,
            cargs,
            sphome,
            ccallee,
            spmeta.noBrand === true ? NO_BRAND : sp.prototype,
          );
          const sresObj =
            (typeof sres === "object" && sres !== null) ||
            typeof sres === "function"
              ? sres
              : inst;
          if (cmeta.noBrand !== true) addBrand(sresObj, ccallee.prototype);
          stPush(ctx.frame, sresObj);
        } else {
          const nativeRes = Reflect.construct(
            sp as Function,
            cargs,
            ccallee as unknown as Function,
          );
          if (cmeta.noBrand !== true) addBrand(nativeRes, ccallee.prototype);
          stPush(ctx.frame, nativeRes);
        }
      } else {
        if (cmeta.noBrand !== true) addBrand(inst, ccallee.prototype);
        stPush(ctx.frame, inst);
      }
    } else if (typeof ccallee === "function") {
      assertNoDynamicCode(ccallee);
      // 生成器 / 异步函数不可作为构造器：new g() 抛 TypeError。
      if (
        isHandle(ccallee) &&
        (isGenerator(ctx.module, ccallee.functionId) ||
          isAsync(ctx.module, ccallee.functionId))
      ) {
        throw new TypeError("Byteveil VM: function is not a constructor");
      }
      stPush(ctx.frame, Reflect.construct(ccallee, cargs));
    } else {
      throw new TypeError("Byteveil VM: construct target is not constructible");
    }
  }
};

OP_HANDLERS[95] = (ctx) => {
  stPush(ctx.frame, ctx.frame.newTarget);
};

OP_HANDLERS[97] = (ctx) => {
  stPush(ctx.frame, ctx.rt.importMeta);
};

OP_HANDLERS[98] = (ctx) => {
  {
    const a98 = ctx.reader.readOperand();
    const v98 = stTakeTop(ctx.frame, a98);
    stPush(ctx.frame, ctx.rt.importFn(v98[0], v98[1]));
  }
};

OP_HANDLERS[96] = (ctx) => {
  {
    const scargc = ctx.reader.readOperand();
    const scargv = stTakeTop(ctx.frame, scargc);
    const stackedCallee = stPop(ctx.frame);
    let scthis = stPop(ctx.frame);
    // 箭头函数没有自己的 this：编译期把它当作 undefined 传入，super() 需要
    // 取词法外层派生构造器的 this，否则超类构造器拿不到新建的实例。
    const bindTarget = superBindTarget(ctx.frame);
    if ((scthis === undefined || scthis === null) && bindTarget !== undefined) {
      scthis = bindTarget.thisValue;
    }
    // super() 的构造器是 GetSuperConstructor()：构造函数的 [[Prototype]] 的当前值，
    // 而不是编译期/类定义时缓存的父类。Object.setPrototypeOf(C, X) 必须被观察到。
    const scowner = superOwnerOf(ctx.frame);
    const sccallee =
      scowner !== undefined
        ? Reflect.getPrototypeOf(Object(scowner))
        : stackedCallee;
    // SuperCall 在构造父类之后才检查 this 是否已初始化（重复 super()
    // 或经箭头函数晚调用）：父构造仍会被调用，随后抛 ReferenceError。
    const thisWasInitialized = superThisInitialized(ctx.frame, ctx.frames);

    if (
      isClassHandle(sccallee) &&
      CLASS_META.get(sccallee as object)!.ctor !== NO_NAME
    ) {
      const smeta = CLASS_META.get(sccallee as object)!;
      // 二次 super() 仍要构造：用一个全新的接收者，避免把父类私有品牌
      // 重复装到已初始化的 this 上（原生这里是 Construct 出来的新对象）。
      const receiver = thisWasInitialized
        ? Object.create(
            (ctx.frame.newTarget as { prototype?: object } | undefined)
              ?.prototype ?? (sccallee as { prototype: object }).prototype,
          )
        : scthis;
      const schome = Object.getPrototypeOf(
        (sccallee as { prototype: object }).prototype,
      );
      const scmeta = ctx.module.functions[smeta.ctor];
      pushFrame(
        ctx.frames,
        ctx.module,
        smeta.ctor,
        receiver,
        scargv,
        smeta.ctorEnv,
        schome,
        ctx.frame.newTarget,
        undefined,
        undefined,
        smeta.noBrand === true
          ? NO_BRAND
          : (sccallee as { prototype: object }).prototype,
        sccallee,
      );
      ctx.frames[ctx.frames.length - 1]!.constructResult =
        (scmeta!.flags & 16) !== 0 ? undefined : receiver;
      ctx.frames[ctx.frames.length - 1]!.fromSuperCall = true;
      if (thisWasInitialized) {
        // 父构造器在独立帧里执行，这里先埋下错误，等它返回、控制权回到
        // 当前帧时再抛（BindThisValue 失败），这样派生构造器体内的 try/catch
        // 才能捕获，且父构造器的副作用已经发生。
        markPendingSuperError(ctx.frame);
      }
      return;
    }
    if (typeof sccallee === "function") {
      const scres = Reflect.construct(
        sccallee,
        scargv,
        ctx.frame.newTarget || sccallee,
      );
      if (!thisWasInitialized) {
        const bind = bindTarget ?? ctx.frame;
        bind.thisValue = scres;
        bind.constructResult = scres;
        markThisInitialized(bind);
      }
      stPush(ctx.frame, scres);
    } else {
      stPush(ctx.frame, callHost(sccallee, scthis, scargv));
    }
    if (thisWasInitialized) {
      throw new ReferenceError(
        "Byteveil VM: super() called after this was initialized",
      );
    }
  }
};

OP_HANDLERS[60] = (ctx) => {
  stPush(ctx.frame, +stPop(ctx.frame));
};

OP_HANDLERS[61] = (ctx) => {
  stPush(ctx.frame, toNumeric(stPop(ctx.frame)));
};

OP_HANDLERS[62] = (ctx) => {
  {
    const v137 = stPop(ctx.frame);
    stPush(
      ctx.frame,
      typeof v137 === "bigint" ? v137 + 1n : (v137 as number) + 1,
    );
  }
};

OP_HANDLERS[63] = (ctx) => {
  {
    const v138 = stPop(ctx.frame);
    stPush(
      ctx.frame,
      typeof v138 === "bigint" ? v138 - 1n : (v138 as number) - 1,
    );
  }
};

// 模板对象缓存表：操作数是站点常量的索引，按裸数组下标读写（无 Map 哈希，
// 也避免原型链上的数字 setter）；每次运行共享同一个模板对象。
OP_HANDLERS[85] = (ctx) => {
  {
    const site139 = ctx.reader.readOperand();
    stPush(ctx.frame, ctx.rt.templateCache[site139]);
  }
};

OP_HANDLERS[86] = (ctx) => {
  {
    const site140 = ctx.reader.readOperand();
    const tmpl140 = stPop(ctx.frame);
    ctx.rt.templateCache[site140] = tmpl140;
    stPush(ctx.frame, tmpl140);
  }
};

OP_HANDLERS[87] = (ctx) => {
  {
    const raw164 = stPop(ctx.frame) as unknown[];
    const cooked164 = stPop(ctx.frame) as unknown[];
    Object.freeze(raw164);
    Object.defineProperty(cooked164, "raw", {
      value: raw164,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.freeze(cooked164);
    stPush(ctx.frame, cooked164);
  }
};

OP_HANDLERS[46] = (ctx) => {
  {
    const i46 = ctx.reader.readOperand();
    const l46 = stPop(ctx.frame);
    stPush(ctx.frame, l46 + (ctx.module.constants[i46] as number));
  }
};

OP_HANDLERS[47] = (ctx) => {
  {
    const i47 = ctx.reader.readOperand();
    const l47 = stPop(ctx.frame);
    stPush(ctx.frame, l47 - (ctx.module.constants[i47] as number));
  }
};

OP_HANDLERS[48] = (ctx) => {
  {
    const i48 = ctx.reader.readOperand();
    const l48 = stPop(ctx.frame);
    stPush(ctx.frame, l48 * (ctx.module.constants[i48] as number));
  }
};

OP_HANDLERS[49] = (ctx) => {
  {
    const i49 = ctx.reader.readOperand();
    const l49 = stPop(ctx.frame);
    stPush(ctx.frame, l49 / (ctx.module.constants[i49] as number));
  }
};

OP_HANDLERS[50] = (ctx) => {
  {
    const i50 = ctx.reader.readOperand();
    const l50 = stPop(ctx.frame);
    stPush(ctx.frame, l50 % (ctx.module.constants[i50] as number));
  }
};

OP_HANDLERS[51] = (ctx) => {
  {
    const r51 = stPop(ctx.frame);
    const l51 = stPop(ctx.frame);
    stPush(ctx.frame, l51 & r51);
  }
};

OP_HANDLERS[52] = (ctx) => {
  {
    const r52 = stPop(ctx.frame);
    const l52 = stPop(ctx.frame);
    stPush(ctx.frame, l52 | r52);
  }
};

OP_HANDLERS[53] = (ctx) => {
  {
    const r53 = stPop(ctx.frame);
    const l53 = stPop(ctx.frame);
    stPush(ctx.frame, l53 ^ r53);
  }
};

OP_HANDLERS[54] = (ctx) => {
  {
    const r54 = stPop(ctx.frame);
    const l54 = stPop(ctx.frame);
    stPush(ctx.frame, l54 << r54);
  }
};

OP_HANDLERS[55] = (ctx) => {
  {
    const r55 = stPop(ctx.frame);
    const l55 = stPop(ctx.frame);
    stPush(ctx.frame, l55 >> r55);
  }
};

OP_HANDLERS[56] = (ctx) => {
  {
    const r56 = stPop(ctx.frame);
    const l56 = stPop(ctx.frame);
    stPush(ctx.frame, l56 >>> r56);
  }
};

OP_HANDLERS[57] = (ctx) => {
  stPush(ctx.frame, ~stPop(ctx.frame));
};

OP_HANDLERS[58] = (ctx) => {
  {
    const r58 = stPop(ctx.frame);
    const l58 = stPop(ctx.frame);
    stPush(ctx.frame, l58 instanceof r58);
  }
};

OP_HANDLERS[26] = (ctx) => {
  {
    const r26 = stPop(ctx.frame);
    const l26 = stPop(ctx.frame);
    stPush(ctx.frame, l26 in r26);
  }
};

OP_HANDLERS[27] = (ctx) => {
  {
    const k27 = stPop(ctx.frame);
    const o27 = stPop(ctx.frame);
    // 原始值作为基对象时先装箱；null/undefined 在属性访问阶段就抛 TypeError。
    if (o27 === null || o27 === undefined) {
      throw new TypeError("Cannot convert undefined or null to object");
    }
    const target27 = Object(o27);
    const deleted27 = Reflect.deleteProperty(target27, k27);
    if (ctx.frame.strict && !deleted27) {
      throw new TypeError(
        `Cannot delete property '${String(k27)}' of ${String(o27)}`,
      );
    }
    stPush(ctx.frame, deleted27);
  }
};

OP_HANDLERS[92] = (ctx) => {
  {
    let ai = ctx.frames.length - 1;
    while (ai > 0 && ctx.frames[ai]!.isArrow) {
      ai--;
    }
    const af = ctx.frames[ai]!;
    if (!af.argumentsObject) {
      const fn92 = ctx.module.functions[af.functionId];
      const mapped92 = !!fn92 && (fn92.flags & 64) !== 0;
      let cells92: Cell[] | undefined;
      if (mapped92) {
        // 环境记录是裸数组（见 createBareArray），没有 slice 可用，手动复制前 n 个
        // Cell 引用；这里只是把映射关系交给 makeArgumentsObject，不需要原型。
        const count92 = Math.min(fn92.paramCount, af.args.length);
        const copy92: Cell[] = createBareArray<Cell>(count92);
        for (let i92 = 0; i92 < count92; i92++) {
          copy92[i92] = af.environment[i92]!;
        }
        cells92 = copy92;
      }
      af.argumentsObject = makeArgumentsObject(
        af.args,
        af.strict,
        cells92,
        af.callee,
        !!fn92 && (fn92.flags & 8192) !== 0,
      );
    }
    stPush(ctx.frame, af.argumentsObject);
  }
};

OP_HANDLERS[32] = (ctx) => {
  {
    // for-in 键快照：自身 + 原型链的可枚举字符串键，null/undefined 为空。
    stPush(ctx.frame, forInKeys(stPop(ctx.frame)));
  }
};

OP_HANDLERS[16] = (ctx) => {
  {
    // INIT_FUNCTION_NAME：将当前函数句柄写入名称绑定槽并标记 fnNameBinding。
    const slot13 = ctx.reader.readOperand();
    const c13 = resolveCell(ctx.frame, 0, slot13);
    c13.value = ctx.frame.callee;
    c13.initialized = true;
    c13.fnNameBinding = true;
  }
};

// 槽位-常量有序比较（`>` / `>=` 及其短跳形态、平坦帧无保护短跳形态）。
// 走表驱动分发，不扩大主循环 switch 的指令面积；语义与 `<` / `<=` 版本对称。
OP_HANDLERS[328] = (ctx) => {
  cmpLocalConstGreater(ctx.frame, ctx.reader, ctx.module, false, true);
};

OP_HANDLERS[329] = (ctx) => {
  cmpLocalConstGreater(ctx.frame, ctx.reader, ctx.module, false, false);
};

OP_HANDLERS[330] = (ctx) => {
  cmpLocalConstGreater(ctx.frame, ctx.reader, ctx.module, true, true);
};

OP_HANDLERS[331] = (ctx) => {
  cmpLocalConstGreater(ctx.frame, ctx.reader, ctx.module, true, false);
};

OP_HANDLERS[332] = (ctx) => {
  plainCmpLocalConstGreater(ctx.frame, ctx.reader, ctx.module, false);
};

OP_HANDLERS[333] = (ctx) => {
  plainCmpLocalConstGreater(ctx.frame, ctx.reader, ctx.module, true);
};

// 槽位-常量相等比较：短跳变体内联在主循环 switch（热路径少一次间接调用），
// 长跳变体仍走表驱动分发。
OP_HANDLERS[364] = (ctx) => {
  cmpLocalConstEquality(ctx.frame, ctx.reader, ctx.module, "===", false, false);
};

OP_HANDLERS[366] = (ctx) => {
  cmpLocalConstEquality(ctx.frame, ctx.reader, ctx.module, "!==", false, false);
};

OP_HANDLERS[368] = (ctx) => {
  cmpLocalConstEquality(ctx.frame, ctx.reader, ctx.module, "==", false, false);
};

OP_HANDLERS[370] = (ctx) => {
  cmpLocalConstEquality(ctx.frame, ctx.reader, ctx.module, "!=", false, false);
};

/**
 * BITWISE_CHAIN：执行编译期编排好的位运算计划。
 *
 * 计划把连续的读槽 / 常量 / 位运算 / 写槽编排成微操作序列，运行时只做一次
 * opcode 分发后在同一处理器内跑完整段计算，省去逐指令经 step 分发与栈顶
 * 边界检查。计划字符串首次使用时解码为定长三元组并缓存在 Runtime 上，
 * 之后由 CSP 安全的计划解释器执行；求值顺序、TDZ / const / fnNameBinding
 * 检查与逐条展开完全等价。
 */
OP_HANDLERS[334] = (ctx) => {
  const rt = ctx.rt;
  const planIndex = ctx.reader.readOperand();
  let runner = rt.bitwisePlans[planIndex];
  if (runner === undefined) {
    const plan = decodeBitwisePlan(ctx.module.constants[planIndex] as string);
    runner = compileBitwisePlan(plan);
    rt.bitwisePlans[planIndex] = runner;
  }
  const frame = ctx.frame;
  const env = frame.environment;
  runner(
    frame,
    ctx.module.constants,
    env,
    env.constructor === EnvironmentRecord,
  );
};

/**
 * LOOP_PLAN：执行编译期编排好的整段简单计数循环。
 *
 * 计划字符串首次使用时解码并编译为专用执行器，按常量索引缓存在 Runtime 上；
 * 一次 opcode 分发后在紧凑的 JS 循环里跑完全部迭代。语义与逐轮执行原循环步
 * 完全等价（平坦帧走裸值快速分支，Cell 帧逐项复刻保护检查）。
 */
OP_HANDLERS[467] = (ctx) => {
  const rt = ctx.rt;
  const planIndex = ctx.reader.readOperand();
  let runner = rt.loopPlans[planIndex];
  if (runner === undefined) {
    runner = compileLoopPlan(
      decodeLoopPlan(ctx.module.constants[planIndex] as string),
    );
    rt.loopPlans[planIndex] = runner;
  }
  const env = ctx.frame.environment;
  runner(ctx.frame, env, env.constructor === EnvironmentRecord);
};

// GUARD_SELF_CALLEE：自递归内联的调用点守卫。窥视栈顶被调用者，若仍是模块
// 入口函数句柄则压入 true，否则压入 false（内联路径与普通调用路径各走一条）。
OP_HANDLERS[468] = (ctx) => {
  const rt = ctx.rt;
  let handle = rt.entryFuncHandle;
  if (handle === undefined) {
    handle = rt.getGlobalFunction(0);
    rt.entryFuncHandle = handle;
  }
  const frame = ctx.frame;
  if (frame.sp < 1) throwStackUnderflowError();
  stPush(frame, frame.stack[frame.sp - 1] === handle);
};

// 平坦帧无保护自增/自减：只由 PLAIN_OPCODE_ALIAS 在编译期改写发射，
// 因此槽位环境必定是裸值数组，无 TDZ / const / fnNameBinding 检查。
// 走表驱动分发，不扩大主循环 switch 的指令面积。
OP_HANDLERS[345] = (ctx) => {
  const slots = ctx.frame.environment as unknown as Value[];
  const slot = ctx.reader.readOperand();
  const value = toNumeric(slots[slot]!);
  slots[slot] = typeof value === "bigint" ? value + 1n : value + 1;
};

/** 平坦帧无保护累加：编译期已证明无 TDZ / const / NFE 写保护。 */
OP_HANDLERS[403] = (ctx) => {
  const r = ctx.reader;
  const a = r.readOperand();
  const b = r.readOperand();
  const slots = ctx.frame.environment as unknown as Value[];
  slots[a] = (slots[a] as any) + (slots[b] as any);
};

// ── 常量 / 本地算术累加循环步（404–423） ──
// 这些指令只在编译期由 IR 融合产生，处理器同时覆盖 Cell 环境与平坦帧
// 裸值数组，检查顺序与两条原指令展开逐项一致。

type ArithAccumLoopOp = "+" | "-" | "*" | "/" | "%";

/** 按运算符执行 `left op right`，保留 JS 原生类型转换与 BigInt 语义。 */
function applyArithAccumLoop(
  operator: ArithAccumLoopOp,
  left: Value,
  right: Value,
): Value {
  switch (operator) {
    case "+":
      return (left as any) + (right as any);
    case "-":
      return (left as any) - (right as any);
    case "*":
      return (left as any) * (right as any);
    case "/":
      return (left as any) / (right as any);
    case "%":
      return (left as any) % (right as any);
  }
}

/** 读取循环步指令末尾的跳转目标（短跳相对、长跳绝对）。 */
function readLoopStepJump(
  r: BytecodeReader,
  module: BytecodeModule,
  isShort: boolean,
): number {
  if (isShort) {
    const pos = r.pos;
    r.pos = pos + 1;
    return r.pos + ((r.bytes[pos]! << 24) >> 24);
  }
  return module.targetWidth === 2 ? r.readU16() : r.readU32();
}

/** 对索引槽执行 `index += 1`（与 INCREMENT_LOCAL 相同的 TDZ / 写保护检查）。 */
function incrementLoopIndexCell(
  frame: VMFrame,
  env: EnvironmentRecord,
  slot: number,
): void {
  const cell = env[slot]!;
  if (!cell.initialized) throwTdzError();
  const numeric = toNumeric(cell.value);
  if (cell.constant === true) throwConstAssignError();
  if (cell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
  } else {
    cell.value = typeof numeric === "bigint" ? numeric + 1n : numeric + 1;
  }
}

/** 累加并写回目标槽（与 *LocalToAccAndStore / *ConstToAccAndStore 相同的检查顺序）。 */
function writeAccumCell(frame: VMFrame, cell: Cell, next: Value): void {
  if (cell.constant === true) throwConstAssignError();
  if (cell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
    return;
  }
  if (cell.tdz === true && !cell.initialized) throwTdzError();
  cell.value = next;
  cell.initialized = true;
}

/**
 * 常量累加循环步：`target = target op const; index += 1;
 * if (index < bound) jump loop`。操作数 `[target][index][bound][constIndex]`。
 */
function runAccumConstLoopStep(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  operator: ArithAccumLoopOp,
  isShort: boolean,
): void {
  const target = r.readOperand();
  const index = r.readOperand();
  const bound = r.readOperand();
  const constant = module.constants[r.readOperand()]!;
  const jumpTo = readLoopStepJump(r, module, isShort);
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    slots[target] = applyArithAccumLoop(operator, slots[target], constant);
    const numeric = toNumeric(slots[index]);
    slots[index] =
      typeof numeric === "bigint" ? numeric + 1n : (numeric as number) + 1;
    if ((slots[index] as number) < (slots[bound] as number)) {
      r.pos = jumpTo;
    }
    return;
  }
  const targetCell = env[target]!;
  if (!targetCell.initialized) throwTdzError();
  const next = applyArithAccumLoop(operator, targetCell.value, constant);
  writeAccumCell(frame, targetCell, next);
  incrementLoopIndexCell(frame, env, index);
  // 与展开形态一致：自增后重新读取索引槽的 Cell 再比较。
  const leftCell = env[index]!;
  const boundCell = env[bound]!;
  if (!leftCell.initialized || !boundCell.initialized) throwTdzError();
  if ((leftCell.value as number) < (boundCell.value as number)) {
    r.pos = jumpTo;
  }
}

/**
 * 本地算术循环步：`target = target op first; index += 1;
 * if (index < bound) jump loop`。操作数 `[target][first][index][bound]`。
 */
function runAccumLocalArithLoopStep(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  operator: "-" | "*" | "/" | "%",
  isShort: boolean,
): void {
  const target = r.readOperand();
  const first = r.readOperand();
  const index = r.readOperand();
  const bound = r.readOperand();
  const jumpTo = readLoopStepJump(r, module, isShort);
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    slots[target] = applyArithAccumLoop(operator, slots[target], slots[first]);
    const numeric = toNumeric(slots[index]);
    slots[index] =
      typeof numeric === "bigint" ? numeric + 1n : (numeric as number) + 1;
    if ((slots[index] as number) < (slots[bound] as number)) {
      r.pos = jumpTo;
    }
    return;
  }
  const targetCell = env[target]!;
  const firstCell = env[first]!;
  if (!targetCell.initialized || !firstCell.initialized) throwTdzError();
  const next = applyArithAccumLoop(operator, targetCell.value, firstCell.value);
  writeAccumCell(frame, targetCell, next);
  incrementLoopIndexCell(frame, env, index);
  const leftCell = env[index]!;
  const boundCell = env[bound]!;
  if (!leftCell.initialized || !boundCell.initialized) throwTdzError();
  if ((leftCell.value as number) < (boundCell.value as number)) {
    r.pos = jumpTo;
  }
}

/**
 * 常量乘法累加循环步：`target += index * const; index += 1;
 * if (index < bound) jump loop`。操作数 `[target][index][bound][constIndex]`。
 */
function runAccumLocalMulConstLoopStep(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  isShort: boolean,
): void {
  const target = r.readOperand();
  const index = r.readOperand();
  const bound = r.readOperand();
  const constant = module.constants[r.readOperand()] as number;
  const jumpTo = readLoopStepJump(r, module, isShort);
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    slots[target] =
      (slots[target] as number) + (slots[index] as number) * constant;
    const numeric = toNumeric(slots[index]);
    slots[index] =
      typeof numeric === "bigint" ? numeric + 1n : (numeric as number) + 1;
    if ((slots[index] as number) < (slots[bound] as number)) {
      r.pos = jumpTo;
    }
    return;
  }
  const targetCell = env[target]!;
  const indexCell = env[index]!;
  if (!targetCell.initialized || !indexCell.initialized) throwTdzError();
  const next =
    (targetCell.value as number) + (indexCell.value as number) * constant;
  writeAccumCell(frame, targetCell, next);
  incrementLoopIndexCell(frame, env, index);
  const leftCell = env[index]!;
  const boundCell = env[bound]!;
  if (!leftCell.initialized || !boundCell.initialized) throwTdzError();
  if ((leftCell.value as number) < (boundCell.value as number)) {
    r.pos = jumpTo;
  }
}

// 常量 / 本地算术累加循环步：短跳 / 长跳成对登记。
OP_HANDLERS[404] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "+", true);
};
OP_HANDLERS[405] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "+", false);
};
OP_HANDLERS[406] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "-", true);
};
OP_HANDLERS[407] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "-", false);
};
OP_HANDLERS[408] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "*", true);
};
OP_HANDLERS[409] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "*", false);
};
OP_HANDLERS[410] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "/", true);
};
OP_HANDLERS[411] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "/", false);
};
OP_HANDLERS[412] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "%", true);
};
OP_HANDLERS[413] = (ctx) => {
  runAccumConstLoopStep(ctx.frame, ctx.reader, ctx.module, "%", false);
};
OP_HANDLERS[414] = (ctx) => {
  runAccumLocalArithLoopStep(ctx.frame, ctx.reader, ctx.module, "-", true);
};
OP_HANDLERS[415] = (ctx) => {
  runAccumLocalArithLoopStep(ctx.frame, ctx.reader, ctx.module, "-", false);
};
OP_HANDLERS[416] = (ctx) => {
  runAccumLocalArithLoopStep(ctx.frame, ctx.reader, ctx.module, "*", true);
};
OP_HANDLERS[417] = (ctx) => {
  runAccumLocalArithLoopStep(ctx.frame, ctx.reader, ctx.module, "*", false);
};
OP_HANDLERS[418] = (ctx) => {
  runAccumLocalArithLoopStep(ctx.frame, ctx.reader, ctx.module, "/", true);
};
OP_HANDLERS[419] = (ctx) => {
  runAccumLocalArithLoopStep(ctx.frame, ctx.reader, ctx.module, "/", false);
};
OP_HANDLERS[420] = (ctx) => {
  runAccumLocalArithLoopStep(ctx.frame, ctx.reader, ctx.module, "%", true);
};
OP_HANDLERS[421] = (ctx) => {
  runAccumLocalArithLoopStep(ctx.frame, ctx.reader, ctx.module, "%", false);
};

OP_HANDLERS[422] = (ctx) => {
  runAccumLocalMulConstLoopStep(ctx.frame, ctx.reader, ctx.module, true);
};

OP_HANDLERS[423] = (ctx) => {
  runAccumLocalMulConstLoopStep(ctx.frame, ctx.reader, ctx.module, false);
};

// ARRAY_INDEX_ACCUM_LOOP_STEP：数组 for-of 快路径迭代步 + 绑定初始化 + 累加融合。
// 操作数 `[arr][index][binding][target]` + 绝对跳转目标。
OP_HANDLERS[424] = (ctx) => {
  const { frame, reader, module } = ctx;
  const arrSlot = reader.readOperand();
  const indexSlot = reader.readOperand();
  const bindingSlot = reader.readOperand();
  const targetSlot = reader.readOperand();
  const jumpTo = module.targetWidth === 2 ? reader.readU16() : reader.readU32();
  const env = frame.environment;
  // 与 ARRAY_INDEX_STEP_BRANCH 一致：该指令不进入平坦帧，直接按 Cell 读取。
  const arr = env[arrSlot]!.value as Value[];
  const indexCell = env[indexSlot]!;
  const i = indexCell.value as number;
  if (i < arr.length) {
    indexCell.value = i + 1;
    const bindingCell = env[bindingSlot]!;
    bindingCell.value = arr[i];
    bindingCell.initialized = true;
    // 展开形态：INIT_BINDING 之后紧接 ADD_LOCAL_TO_ACC_AND_STORE（+）。
    const targetCell = env[targetSlot]!;
    if (!targetCell.initialized || !bindingCell.initialized) throwTdzError();
    const next = (targetCell.value as any) + (bindingCell.value as any);
    if (targetCell.constant === true) throwConstAssignError();
    if (targetCell.fnNameBinding === true) {
      if (frame.strict) throwConstAssignError();
    } else {
      if (targetCell.tdz === true && !targetCell.initialized) {
        throwTdzError();
      }
      targetCell.value = next;
      targetCell.initialized = true;
    }
    reader.pos = jumpTo;
  } else {
    // 条件不成立时压入占位，沿终结符落空到 fastExit（那里 POP 占位）。
    stPush(frame, undefined);
  }
};

/**
 * 属性读取公共实现（与 GET_PROPERTY_LOCAL_DYNAMIC 相同的语义）：
 * 空值检查 → 私有 mangled 成员品牌校验 / 读取 → 普通键控读取（receiver 保留原始值）。
 */
function readLocalPropertyValue(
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
  return (obj as any)[key];
}

/**
 * 属性写入公共实现（与 SET_PROPERTY 相同的语义）：
 * 空值检查 → 私有 mangled 成员品牌校验 → `Reflect.set(Object(obj), key, value, obj)`，
 * 严格模式写入失败抛 TypeError。
 */
function writeLocalProperty(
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
function writePlainPropertyValue(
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

// SET_PROPERTY_LOCAL：`load-local2 obj key; load-local value; set-property` 融合。
// 操作数 `[obj][key][value]`，无栈效应；检查顺序与展开逐项一致。
OP_HANDLERS[425] = (ctx) => {
  const { frame, reader } = ctx;
  const objSlot = reader.readOperand();
  const keySlot = reader.readOperand();
  const valueSlot = reader.readOperand();
  const env = frame.environment;
  let obj: Value;
  let key: PropertyKey;
  let value: Value;
  if (env.constructor !== EnvironmentRecord) {
    // 平坦帧：槽位直接存裸值，无 Cell / TDZ 检查。
    const slots = env as unknown as Value[];
    obj = slots[objSlot]!;
    key = slots[keySlot] as PropertyKey;
    value = slots[valueSlot]!;
  } else {
    const objCell = env[objSlot]!;
    if (!objCell.initialized) throwTdzError();
    obj = objCell.value as Value;
    const keyCell = env[keySlot]!;
    if (!keyCell.initialized) throwTdzError();
    key = keyCell.value as PropertyKey;
    const valueCell = env[valueSlot]!;
    if (!valueCell.initialized) throwTdzError();
    value = valueCell.value;
  }
  writeLocalProperty(frame, obj, key, value);
};

/** 常量键对象字面量的键列表缓存：按模块 + 常量池下标解析一次 JSON 后复用。 */
const MAKE_OBJECT_KEYS_CACHE = new WeakMap<
  BytecodeModule,
  Map<number, readonly PropertyKey[]>
>();

function makeObjectKeyList(
  module: BytecodeModule,
  constIndex: number,
): readonly PropertyKey[] {
  let cache = MAKE_OBJECT_KEYS_CACHE.get(module);
  if (cache === undefined) {
    cache = new Map();
    MAKE_OBJECT_KEYS_CACHE.set(module, cache);
  }
  let keys = cache.get(constIndex);
  if (keys === undefined) {
    keys = JSON.parse(module.constants[constIndex] as string) as string[];
    cache.set(constIndex, keys);
  }
  return keys;
}

// SET_PROPERTY_CONST_LOCAL：常量键属性写入 `obj[constants[k]] = value`。
// 操作数 `[obj][value][constIndex]`，无栈效应；读槽顺序与展开一致。
OP_HANDLERS[471] = (ctx) => {
  const { frame, reader, module } = ctx;
  const objSlot = reader.readOperand();
  const valueSlot = reader.readOperand();
  const keyIndex = reader.readOperand();
  const env = frame.environment;
  let obj: Value;
  let value: Value;
  if (env.constructor !== EnvironmentRecord) {
    // 平坦帧：槽位直接存裸值，无 Cell / TDZ 检查。
    const slots = env as unknown as Value[];
    obj = slots[objSlot]!;
    value = slots[valueSlot]!;
  } else {
    const objCell = env[objSlot]!;
    if (!objCell.initialized) throwTdzError();
    obj = objCell.value as Value;
    const valueCell = env[valueSlot]!;
    if (!valueCell.initialized) throwTdzError();
    value = valueCell.value;
  }
  const key = module.constants[keyIndex] as PropertyKey;
  if (getPrivateKeyFlags(module)[keyIndex] === 1) {
    writeLocalProperty(frame, obj, key, value);
  } else {
    writePlainPropertyValue(frame, obj, key, value);
  }
};

// OPTIONAL_GET_PROPERTY_CONST：`target = source == null ? undefined : source[key]`。
// 操作数 `[target][source][keyConst]`，无栈效应；与 `?.` 展开的判空菱形逐项等价：
// 读源槽 TDZ 检查 → 空值短路（不读属性）→ 属性读取（私有键品牌校验）→ 写目标槽
// constant / fnNameBinding / TDZ 检查顺序不变。
OP_HANDLERS[474] = (ctx) => {
  const { frame, reader, module } = ctx;
  const targetSlot = reader.readOperand();
  const sourceSlot = reader.readOperand();
  const keyIndex = reader.readOperand();
  const key = module.constants[keyIndex] as PropertyKey;
  const isPrivate = getPrivateKeyFlags(module)[keyIndex] === 1;
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    const current = slots[sourceSlot]!;
    slots[targetSlot] =
      current == null
        ? undefined
        : readIndexValue(frame, current, key, isPrivate);
    return;
  }
  const sourceCell = env[sourceSlot]!;
  if (!sourceCell.initialized) throwTdzError();
  const current = sourceCell.value;
  const next =
    current == null
      ? undefined
      : readIndexValue(frame, current, key, isPrivate);
  const targetCell = env[targetSlot]!;
  if (targetCell.constant === true) throwConstAssignError();
  if (targetCell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
    return;
  }
  if (targetCell.tdz === true && !targetCell.initialized) throwTdzError();
  targetCell.value = next;
  targetCell.initialized = true;
};

// NULLISH_SELECT_LOCAL：`slot = slot == null ? constants[k] : slot`。
// 操作数 `[slot][valueConst]`；非空值不写槽（保留写保护检查仅发生在空值写入路径）。
OP_HANDLERS[475] = (ctx) => {
  const { frame, reader, module } = ctx;
  const slot = reader.readOperand();
  const constIndex = reader.readOperand();
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    if (slots[slot] == null) slots[slot] = module.constants[constIndex]!;
    return;
  }
  const cell = env[slot]!;
  if (!cell.initialized) throwTdzError();
  if (cell.value != null) return;
  const value = module.constants[constIndex]!;
  if (cell.constant === true) throwConstAssignError();
  if (cell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
    return;
  }
  if (cell.tdz === true && !cell.initialized) throwTdzError();
  cell.value = value;
  cell.initialized = true;
};

// MAKE_OBJECT_KEYS：静态键对象字面量，栈 [v0..vN-1] → [obj]。
OP_HANDLERS[472] = (ctx) => {
  const { frame, reader, module } = ctx;
  const keyListIndex = reader.readOperand();
  const keys = makeObjectKeyList(module, keyListIndex);
  const count = keys.length;
  const sp = frame.sp;
  const base = sp - count;
  if (base < 0) throwStackUnderflowError();
  const stack = frame.stack;
  frame.sp = base;
  switch (count) {
    case 1:
      stPush(frame, { [keys[0]!]: stack[base]! });
      break;
    case 2:
      stPush(frame, {
        [keys[0]!]: stack[base]!,
        [keys[1]!]: stack[base + 1]!,
      });
      break;
    case 3:
      stPush(frame, {
        [keys[0]!]: stack[base]!,
        [keys[1]!]: stack[base + 1]!,
        [keys[2]!]: stack[base + 2]!,
      });
      break;
    case 4:
      stPush(frame, {
        [keys[0]!]: stack[base]!,
        [keys[1]!]: stack[base + 1]!,
        [keys[2]!]: stack[base + 2]!,
        [keys[3]!]: stack[base + 3]!,
      });
      break;
    default: {
      // 属性定义走 CreateDataProperty 语义，避免命中 Object.prototype 上的
      // setter；重复键按源顺序后写覆盖前写。
      const obj: Record<PropertyKey, Value> = {};
      for (let k = 0; k < count; k++) {
        Object.defineProperty(obj, keys[k]!, {
          value: stack[base + k],
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      stPush(frame, obj);
    }
  }
};

// SET_PROPERTY_CONST2_LOCAL：常量键值属性写入 obj[key] = value。
OP_HANDLERS[473] = (ctx) => {
  const { frame, reader, module } = ctx;
  const objSlot = reader.readOperand();
  const keyIndex = reader.readOperand();
  const valueIndex = reader.readOperand();
  const env = frame.environment;
  let obj: Value;
  if (env.constructor !== EnvironmentRecord) {
    obj = (env as unknown as Value[])[objSlot]!;
  } else {
    const objCell = env[objSlot]!;
    if (!objCell.initialized) throwTdzError();
    obj = objCell.value as Value;
  }
  const key = module.constants[keyIndex] as PropertyKey;
  const value = module.constants[valueIndex]!;
  if (getPrivateKeyFlags(module)[keyIndex] === 1) {
    writeLocalProperty(frame, obj, key, value);
  } else {
    writePlainPropertyValue(frame, obj, key, value);
  }
};

/**
 * 属性复合赋值（局部 / 常量右操作数）公共实现：
 * `result = obj[key] op rhs; obj[key] = result`，无栈效应。
 * 顺序照搬展开：读 obj/key 槽（TDZ）→ 属性读取 → 读 rhs → 运算 →
 * 写 result 槽（含保护检查）→ 重读三槽 → SET_PROPERTY 语义写回。
 */
function runPropAccum(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  operator: ArithAccumLoopOp,
  isConst: boolean,
): void {
  const objSlot = r.readOperand();
  const keySlot = r.readOperand();
  let sourceSlot = 0;
  let resultSlot = 0;
  let constant: Value;
  if (isConst) {
    // 常量形态布局：[obj][key][result][constIndex]。
    resultSlot = r.readOperand();
    constant = module.constants[r.readOperand()];
  } else {
    // 局部形态布局：[obj][key][source][result]。
    sourceSlot = r.readOperand();
    resultSlot = r.readOperand();
  }
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    const oldValue = readLocalPropertyValue(
      frame,
      slots[objSlot]!,
      slots[keySlot] as PropertyKey,
    );
    const rhs = isConst ? constant : slots[sourceSlot]!;
    const next = applyArithAccumLoop(operator, oldValue, rhs);
    slots[resultSlot] = next;
    writeLocalProperty(
      frame,
      slots[objSlot]!,
      slots[keySlot] as PropertyKey,
      slots[resultSlot]!,
    );
    return;
  }
  const objCell = env[objSlot]!;
  if (!objCell.initialized) throwTdzError();
  const keyCell = env[keySlot]!;
  if (!keyCell.initialized) throwTdzError();
  const oldValue = readLocalPropertyValue(
    frame,
    objCell.value as Value,
    keyCell.value as PropertyKey,
  );
  let rhs: Value;
  if (isConst) {
    rhs = constant;
  } else {
    const sourceCell = env[sourceSlot]!;
    if (!sourceCell.initialized) throwTdzError();
    rhs = sourceCell.value;
  }
  const next = applyArithAccumLoop(operator, oldValue, rhs);
  const resultCell = env[resultSlot]!;
  writeAccumCell(frame, resultCell, next);
  // 与展开形态一致：set-property-local 重新读取 obj / key / result 槽。
  if (!objCell.initialized) throwTdzError();
  if (!keyCell.initialized) throwTdzError();
  if (!resultCell.initialized) throwTdzError();
  writeLocalProperty(
    frame,
    objCell.value as Value,
    keyCell.value as PropertyKey,
    resultCell.value,
  );
}

// 属性复合赋值（局部右操作数）：426–430。
OP_HANDLERS[426] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "+", false);
};
OP_HANDLERS[427] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "-", false);
};
OP_HANDLERS[428] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "*", false);
};
OP_HANDLERS[429] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "/", false);
};
OP_HANDLERS[430] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "%", false);
};
// 属性复合赋值（常量右操作数）：431–435。
OP_HANDLERS[431] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "+", true);
};
OP_HANDLERS[432] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "-", true);
};
OP_HANDLERS[433] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "*", true);
};
OP_HANDLERS[434] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "/", true);
};
OP_HANDLERS[435] = (ctx) => {
  runPropAccum(ctx.frame, ctx.reader, ctx.module, "%", true);
};

// ── 属性链比较、属性/索引链读取与属性累加超级指令（476–521） ──
// 均由编译期把固定 IR 形状融合而来，语义与展开形态逐项一致。

/** 读取跳转目标（短跳相对、长跳绝对），返回目标绝对位置。 */
function readBranchTarget(
  r: BytecodeReader,
  module: BytecodeModule,
  isShort: boolean,
): number {
  if (isShort) {
    const pos = r.pos;
    r.pos = pos + 1;
    return r.pos + ((r.bytes[pos]! << 24) >> 24);
  }
  return module.targetWidth === 2 ? r.readU16() : r.readU32();
}

/** 读槽位值：Cell 环境做 TDZ 检查，平坦帧直接取裸值。 */
function loadSlotValue(frame: VMFrame, slot: number): Value {
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    return (env as unknown as Value[])[slot]!;
  }
  const cell = env[slot]!;
  if (!cell.initialized) throwTdzError();
  return cell.value;
}

/** 两级常量键属性链读取：`base[firstKey][secondKey]`。 */
function readPropertyChainConst(
  frame: VMFrame,
  base: Value,
  module: BytecodeModule,
  flags: Uint8Array,
  firstKeyIndex: number,
  secondKeyIndex: number,
): Value {
  const mid = readIndexValue(
    frame,
    base,
    module.constants[firstKeyIndex] as PropertyKey,
    flags[firstKeyIndex] === 1,
  );
  return readIndexValue(
    frame,
    mid,
    module.constants[secondKeyIndex] as PropertyKey,
    flags[secondKeyIndex] === 1,
  );
}

/** 属性链两级常量键比较 + 为假跳转：`first <(=) base[k1][k2]`。 */
function cmpLocalPropChain(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  orEqual: boolean,
  isShort: boolean,
): void {
  const firstSlot = r.readOperand();
  const baseSlot = r.readOperand();
  const firstKeyIndex = r.readOperand();
  const secondKeyIndex = r.readOperand();
  const jumpTo = readBranchTarget(r, module, isShort);
  const env = frame.environment;
  let firstValue: Value;
  let base: Value;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    firstValue = slots[firstSlot]!;
    base = slots[baseSlot]!;
  } else {
    const firstCell = env[firstSlot]!;
    const baseCell = env[baseSlot]!;
    if (!firstCell.initialized || !baseCell.initialized) throwTdzError();
    firstValue = firstCell.value;
    base = baseCell.value;
  }
  const prop = readPropertyChainConst(
    frame,
    base,
    module,
    getPrivateKeyFlags(module),
    firstKeyIndex,
    secondKeyIndex,
  );
  const holds = orEqual
    ? (firstValue as number) <= (prop as number)
    : (firstValue as number) < (prop as number);
  if (!holds) r.pos = jumpTo;
}

/** 回边属性链比较：`first += 1; first <(=) base[k1][k2]`，为真跳转。 */
function incCmpLocalPropChain(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  orEqual: boolean,
  isShort: boolean,
): void {
  const firstSlot = r.readOperand();
  const baseSlot = r.readOperand();
  const firstKeyIndex = r.readOperand();
  const secondKeyIndex = r.readOperand();
  const jumpTo = readBranchTarget(r, module, isShort);
  const env = frame.environment;
  let firstValue: Value;
  let base: Value;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    const numeric = toNumeric(slots[firstSlot]);
    slots[firstSlot] =
      typeof numeric === "bigint" ? numeric + 1n : (numeric as number) + 1;
    firstValue = slots[firstSlot]!;
    base = slots[baseSlot]!;
  } else {
    const firstCell = env[firstSlot]!;
    if (!firstCell.initialized) throwTdzError();
    const numeric = toNumeric(firstCell.value);
    const next: Value =
      typeof numeric === "bigint" ? numeric + 1n : numeric + 1;
    if (firstCell.constant === true) throwConstAssignError();
    if (firstCell.fnNameBinding === true) {
      if (frame.strict) throwConstAssignError();
    } else if (firstCell.tdz === true && !firstCell.initialized) {
      throwTdzError();
    } else {
      firstCell.value = next;
      firstCell.initialized = true;
    }
    firstValue = firstCell.value;
    const baseCell = env[baseSlot]!;
    if (!baseCell.initialized) throwTdzError();
    base = baseCell.value;
  }
  const prop = readPropertyChainConst(
    frame,
    base,
    module,
    getPrivateKeyFlags(module),
    firstKeyIndex,
    secondKeyIndex,
  );
  const holds = orEqual
    ? (firstValue as number) <= (prop as number)
    : (firstValue as number) < (prop as number);
  if (holds) r.pos = jumpTo;
}

// 属性链两级常量键比较（短 / 长）：476–479。
OP_HANDLERS[476] = (ctx) => {
  cmpLocalPropChain(ctx.frame, ctx.reader, ctx.module, false, true);
};
OP_HANDLERS[477] = (ctx) => {
  cmpLocalPropChain(ctx.frame, ctx.reader, ctx.module, false, false);
};
OP_HANDLERS[478] = (ctx) => {
  cmpLocalPropChain(ctx.frame, ctx.reader, ctx.module, true, true);
};
OP_HANDLERS[479] = (ctx) => {
  cmpLocalPropChain(ctx.frame, ctx.reader, ctx.module, true, false);
};
// 回边属性链比较（短 / 长）：480–483。
OP_HANDLERS[480] = (ctx) => {
  incCmpLocalPropChain(ctx.frame, ctx.reader, ctx.module, false, true);
};
OP_HANDLERS[481] = (ctx) => {
  incCmpLocalPropChain(ctx.frame, ctx.reader, ctx.module, false, false);
};
OP_HANDLERS[482] = (ctx) => {
  incCmpLocalPropChain(ctx.frame, ctx.reader, ctx.module, true, true);
};
OP_HANDLERS[483] = (ctx) => {
  incCmpLocalPropChain(ctx.frame, ctx.reader, ctx.module, true, false);
};

/** 动态键属性与 undefined 比较 + 为假跳转：`base[key] === undefined`。 */
function cmpLocalDynamicUndefined(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  isShort: boolean,
): void {
  const baseSlot = r.readOperand();
  const keySlot = r.readOperand();
  const jumpTo = readBranchTarget(r, module, isShort);
  const base = loadSlotValue(frame, baseSlot);
  const key = loadSlotValue(frame, keySlot) as PropertyKey;
  const prop = readIndexValue(frame, base, key);
  // 条件 `prop === undefined` 为假时跳转（即 prop 不为 undefined）。
  if (prop !== undefined) r.pos = jumpTo;
}

/** 动态键属性与局部槽严格不等比较 + 为假跳转：`base[key] !== other`。 */
function cmpLocalDynamicLocal(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  isShort: boolean,
): void {
  const baseSlot = r.readOperand();
  const keySlot = r.readOperand();
  const otherSlot = r.readOperand();
  const jumpTo = readBranchTarget(r, module, isShort);
  const base = loadSlotValue(frame, baseSlot);
  const key = loadSlotValue(frame, keySlot) as PropertyKey;
  const prop = readIndexValue(frame, base, key);
  const other = loadSlotValue(frame, otherSlot);
  // 条件 `prop !== other` 为假时跳转（即两者严格相等）。
  if (prop === other) r.pos = jumpTo;
}

// 动态键属性比较分支（短 / 长）：484–487。
OP_HANDLERS[484] = (ctx) => {
  cmpLocalDynamicUndefined(ctx.frame, ctx.reader, ctx.module, true);
};
OP_HANDLERS[485] = (ctx) => {
  cmpLocalDynamicUndefined(ctx.frame, ctx.reader, ctx.module, false);
};
OP_HANDLERS[486] = (ctx) => {
  cmpLocalDynamicLocal(ctx.frame, ctx.reader, ctx.module, true);
};
OP_HANDLERS[487] = (ctx) => {
  cmpLocalDynamicLocal(ctx.frame, ctx.reader, ctx.module, false);
};

// GET_PROPERTY_LOCAL_CONST_INDEX：`base[key][index]`（base / index 为槽位）。
OP_HANDLERS[488] = (ctx) => {
  const { frame, reader, module } = ctx;
  const baseSlot = reader.readOperand();
  const indexSlot = reader.readOperand();
  const keyIndex = reader.readOperand();
  const base = loadSlotValue(frame, baseSlot);
  const mid = readIndexValue(
    frame,
    base,
    module.constants[keyIndex] as PropertyKey,
    getPrivateKeyFlags(module)[keyIndex] === 1,
  );
  const index = loadSlotValue(frame, indexSlot);
  stPush(frame, readIndexValue(frame, mid, index));
};
// GET_PROPERTY_CONST_INDEX：`[base] → [base[key][index]]`（index 为槽位）。
OP_HANDLERS[489] = (ctx) => {
  const { frame, reader, module } = ctx;
  const indexSlot = reader.readOperand();
  const keyIndex = reader.readOperand();
  const base = stPop(frame);
  const mid = readIndexValue(
    frame,
    base,
    module.constants[keyIndex] as PropertyKey,
    getPrivateKeyFlags(module)[keyIndex] === 1,
  );
  const index = loadSlotValue(frame, indexSlot);
  stPush(frame, readIndexValue(frame, mid, index));
};
// GET_PROPERTY_LOCAL_DYNAMIC_INDEX：`base[key][index]`（三槽）。
OP_HANDLERS[490] = (ctx) => {
  const { frame, reader } = ctx;
  const baseSlot = reader.readOperand();
  const keySlot = reader.readOperand();
  const indexSlot = reader.readOperand();
  const base = loadSlotValue(frame, baseSlot);
  const key = loadSlotValue(frame, keySlot) as PropertyKey;
  const mid = readIndexValue(frame, base, key);
  const index = loadSlotValue(frame, indexSlot);
  stPush(frame, readIndexValue(frame, mid, index));
};
// GET_PROPERTY_LOCAL_INDEX_CHAIN：`base[keyBase[keyIndex]]`（三槽）。
OP_HANDLERS[491] = (ctx) => {
  const { frame, reader } = ctx;
  const baseSlot = reader.readOperand();
  const keyBaseSlot = reader.readOperand();
  const keyIndexSlot = reader.readOperand();
  const base = loadSlotValue(frame, baseSlot);
  const keyBase = loadSlotValue(frame, keyBaseSlot);
  const keyIndex = loadSlotValue(frame, keyIndexSlot);
  const key = readIndexValue(frame, keyBase, keyIndex);
  stPush(frame, readIndexValue(frame, base, key));
};

/** 累加结果写回目标槽（与 STORE_LOCAL 的写保护检查一致）。 */
function writeAccumTargetCell(
  frame: VMFrame,
  cell: Cell,
  next: Value,
  push: boolean,
): void {
  if (cell.constant === true) throwConstAssignError();
  if (cell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
    if (push) stPush(frame, next);
    return;
  }
  if (cell.tdz === true && !cell.initialized) throwTdzError();
  cell.value = next;
  cell.initialized = true;
  if (push) stPush(frame, next);
}

/** 属性累加：`target op= base[key]`。 */
function runAccumLocalProp(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  operator: ArithAccumLoopOp,
  push: boolean,
): void {
  const targetSlot = r.readOperand();
  const baseSlot = r.readOperand();
  const keyIndex = r.readOperand();
  const key = module.constants[keyIndex] as PropertyKey;
  const isPrivate = getPrivateKeyFlags(module)[keyIndex] === 1;
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    const targetValue = slots[targetSlot]!;
    const base = slots[baseSlot]!;
    const prop = readIndexValue(frame, base, key, isPrivate);
    const next = applyArithAccumLoop(operator, targetValue, prop);
    slots[targetSlot] = next;
    if (push) stPush(frame, next);
    return;
  }
  const targetCell = env[targetSlot]!;
  const baseCell = env[baseSlot]!;
  if (!targetCell.initialized || !baseCell.initialized) throwTdzError();
  const targetValue = targetCell.value;
  const base = baseCell.value;
  const prop = readIndexValue(frame, base, key, isPrivate);
  const next = applyArithAccumLoop(operator, targetValue, prop);
  writeAccumTargetCell(frame, targetCell, next, push);
}

/** 属性索引链累加：`target op= base[key][index]`。 */
function runAccumLocalPropIndex(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  operator: ArithAccumLoopOp,
  push: boolean,
): void {
  const targetSlot = r.readOperand();
  const baseSlot = r.readOperand();
  const indexSlot = r.readOperand();
  const keyIndex = r.readOperand();
  const key = module.constants[keyIndex] as PropertyKey;
  const isPrivate = getPrivateKeyFlags(module)[keyIndex] === 1;
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    const targetValue = slots[targetSlot]!;
    const base = slots[baseSlot]!;
    const mid = readIndexValue(frame, base, key, isPrivate);
    const index = slots[indexSlot]!;
    const prop = readIndexValue(frame, mid, index);
    const next = applyArithAccumLoop(operator, targetValue, prop);
    slots[targetSlot] = next;
    if (push) stPush(frame, next);
    return;
  }
  const targetCell = env[targetSlot]!;
  const baseCell = env[baseSlot]!;
  if (!targetCell.initialized || !baseCell.initialized) throwTdzError();
  const targetValue = targetCell.value;
  const base = baseCell.value;
  const mid = readIndexValue(frame, base, key, isPrivate);
  const indexCell = env[indexSlot]!;
  if (!indexCell.initialized) throwTdzError();
  const prop = readIndexValue(frame, mid, indexCell.value);
  const next = applyArithAccumLoop(operator, targetValue, prop);
  writeAccumTargetCell(frame, targetCell, next, push);
}

/** 双重索引累加：`target op= base[firstIndex][secondIndex]`。 */
function runAccumLocalDoubleIndex(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  operator: ArithAccumLoopOp,
  push: boolean,
): void {
  const targetSlot = r.readOperand();
  const baseSlot = r.readOperand();
  const firstIndexSlot = r.readOperand();
  const secondIndexSlot = r.readOperand();
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    const targetValue = slots[targetSlot]!;
    const base = slots[baseSlot]!;
    const firstIndex = slots[firstIndexSlot]!;
    const mid = readIndexValue(frame, base, firstIndex);
    const secondIndex = slots[secondIndexSlot]!;
    const prop = readIndexValue(frame, mid, secondIndex);
    const next = applyArithAccumLoop(operator, targetValue, prop);
    slots[targetSlot] = next;
    if (push) stPush(frame, next);
    return;
  }
  const targetCell = env[targetSlot]!;
  const baseCell = env[baseSlot]!;
  if (!targetCell.initialized || !baseCell.initialized) throwTdzError();
  const targetValue = targetCell.value;
  const base = baseCell.value;
  const firstIndexCell = env[firstIndexSlot]!;
  if (!firstIndexCell.initialized) throwTdzError();
  const mid = readIndexValue(frame, base, firstIndexCell.value);
  const secondIndexCell = env[secondIndexSlot]!;
  if (!secondIndexCell.initialized) throwTdzError();
  const prop = readIndexValue(frame, mid, secondIndexCell.value);
  const next = applyArithAccumLoop(operator, targetValue, prop);
  writeAccumTargetCell(frame, targetCell, next, push);
}

// 属性累加（语句 / 值位置）：492–501。
OP_HANDLERS[492] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "+", false);
};
OP_HANDLERS[493] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "-", false);
};
OP_HANDLERS[494] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "*", false);
};
OP_HANDLERS[495] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "/", false);
};
OP_HANDLERS[496] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "%", false);
};
OP_HANDLERS[497] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "+", true);
};
OP_HANDLERS[498] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "-", true);
};
OP_HANDLERS[499] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "*", true);
};
OP_HANDLERS[500] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "/", true);
};
OP_HANDLERS[501] = (ctx) => {
  runAccumLocalProp(ctx.frame, ctx.reader, ctx.module, "%", true);
};
// 属性索引链累加（语句 / 值位置）：502–511。
OP_HANDLERS[502] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "+", false);
};
OP_HANDLERS[503] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "-", false);
};
OP_HANDLERS[504] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "*", false);
};
OP_HANDLERS[505] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "/", false);
};
OP_HANDLERS[506] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "%", false);
};
OP_HANDLERS[507] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "+", true);
};
OP_HANDLERS[508] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "-", true);
};
OP_HANDLERS[509] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "*", true);
};
OP_HANDLERS[510] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "/", true);
};
OP_HANDLERS[511] = (ctx) => {
  runAccumLocalPropIndex(ctx.frame, ctx.reader, ctx.module, "%", true);
};
// 双重索引累加（语句 / 值位置）：512–521。
OP_HANDLERS[512] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "+", false);
};
OP_HANDLERS[513] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "-", false);
};
OP_HANDLERS[514] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "*", false);
};
OP_HANDLERS[515] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "/", false);
};
OP_HANDLERS[516] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "%", false);
};
OP_HANDLERS[517] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "+", true);
};
OP_HANDLERS[518] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "-", true);
};
OP_HANDLERS[519] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "*", true);
};
OP_HANDLERS[520] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "/", true);
};
OP_HANDLERS[521] = (ctx) => {
  runAccumLocalDoubleIndex(ctx.frame, ctx.reader, ctx.module, "%", true);
};

type TopConstCompareOperator =
  "<" | "<=" | ">" | ">=" | "===" | "!==" | "==" | "!=";

/** 原生比较语义：保持左右操作数顺序，可能触发用户 valueOf。 */
function applyCompareOperator(
  left: Value,
  right: Value,
  operator: TopConstCompareOperator,
): boolean {
  switch (operator) {
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    case ">":
      return left > right;
    case ">=":
      return left >= right;
    case "===":
      return left === right;
    case "!==":
      return left !== right;
    case "==":
      return left == right;
    default:
      return left != right;
  }
}

/**
 * 局部槽真值分支：`[slot][rel i8 / target]`，无栈效应。
 * 读槽（TDZ 检查）→ ToBoolean → 按 `jumpIfTrue` 决定跳转条件。
 */
function runJumpIfLocal(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  jumpIfTrue: boolean,
  isShort: boolean,
): void {
  const slot = r.readOperand();
  const jumpTo = readLoopStepJump(r, module, isShort);
  const env = frame.environment;
  let value: Value;
  if (env.constructor !== EnvironmentRecord) {
    value = (env as unknown as Value[])[slot]!;
  } else {
    const cell = env[slot]!;
    if (!cell.initialized) throwTdzError();
    value = cell.value;
  }
  if (Boolean(value) === jumpIfTrue) r.pos = jumpTo;
}

OP_HANDLERS[436] = (ctx) => {
  runJumpIfLocal(ctx.frame, ctx.reader, ctx.module, false, true);
};
OP_HANDLERS[437] = (ctx) => {
  runJumpIfLocal(ctx.frame, ctx.reader, ctx.module, false, false);
};
OP_HANDLERS[438] = (ctx) => {
  runJumpIfLocal(ctx.frame, ctx.reader, ctx.module, true, true);
};
OP_HANDLERS[439] = (ctx) => {
  runJumpIfLocal(ctx.frame, ctx.reader, ctx.module, true, false);
};

/**
 * 栈顶值与常量比较 + 为假跳转：`[constIndex][rel i8 / target]`。
 * 弹出栈顶值与常量按原生语义比较，为假时跳转。
 */
function runCmpTopConst(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  operator: TopConstCompareOperator,
  isShort: boolean,
): void {
  const constant = module.constants[r.readOperand()];
  const jumpTo = readLoopStepJump(r, module, isShort);
  const sp = frame.sp;
  if (sp < 1) throwStackUnderflowError();
  const left = frame.stack[sp - 1]!;
  frame.sp = sp - 1;
  if (!applyCompareOperator(left, constant, operator)) {
    r.pos = jumpTo;
  }
}

// 栈顶值与常量比较分支：440–455（短跳 / 长跳成对）。
OP_HANDLERS[440] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "<", true);
};
OP_HANDLERS[441] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "<", false);
};
OP_HANDLERS[442] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "<=", true);
};
OP_HANDLERS[443] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "<=", false);
};
OP_HANDLERS[444] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, ">", true);
};
OP_HANDLERS[445] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, ">", false);
};
OP_HANDLERS[446] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, ">=", true);
};
OP_HANDLERS[447] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, ">=", false);
};
OP_HANDLERS[448] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "===", true);
};
OP_HANDLERS[449] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "===", false);
};
OP_HANDLERS[450] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "!==", true);
};
OP_HANDLERS[451] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "!==", false);
};
OP_HANDLERS[452] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "==", true);
};
OP_HANDLERS[453] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "==", false);
};
OP_HANDLERS[454] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "!=", true);
};
OP_HANDLERS[455] = (ctx) => {
  runCmpTopConst(ctx.frame, ctx.reader, ctx.module, "!=", false);
};

/** 值位置局部槽比较：`[first][second]`，栈 [] → [boolean]。 */
function runCmpLocalsValue(
  frame: VMFrame,
  r: BytecodeReader,
  operator: TopConstCompareOperator,
): void {
  const first = r.readOperand();
  const second = r.readOperand();
  const env = frame.environment;
  let left: Value;
  let right: Value;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    left = slots[first]!;
    right = slots[second]!;
  } else {
    const firstCell = env[first]!;
    const secondCell = env[second]!;
    if (!firstCell.initialized || !secondCell.initialized) throwTdzError();
    left = firstCell.value;
    right = secondCell.value;
  }
  stPush(frame, applyCompareOperator(left, right, operator));
}

// 值位置局部槽比较：456–463。
OP_HANDLERS[456] = (ctx) => {
  runCmpLocalsValue(ctx.frame, ctx.reader, "<");
};
OP_HANDLERS[457] = (ctx) => {
  runCmpLocalsValue(ctx.frame, ctx.reader, "<=");
};
OP_HANDLERS[458] = (ctx) => {
  runCmpLocalsValue(ctx.frame, ctx.reader, ">");
};
OP_HANDLERS[459] = (ctx) => {
  runCmpLocalsValue(ctx.frame, ctx.reader, ">=");
};
OP_HANDLERS[460] = (ctx) => {
  runCmpLocalsValue(ctx.frame, ctx.reader, "===");
};
OP_HANDLERS[461] = (ctx) => {
  runCmpLocalsValue(ctx.frame, ctx.reader, "!==");
};
OP_HANDLERS[462] = (ctx) => {
  runCmpLocalsValue(ctx.frame, ctx.reader, "==");
};
OP_HANDLERS[463] = (ctx) => {
  runCmpLocalsValue(ctx.frame, ctx.reader, "!=");
};

/**
 * 两级属性链读取的公共实现：先读 `base[firstKey]`，再读结果上的
 * `[secondKey]`。顺序与逐条 `GET_PROPERTY_*` 完全一致 —— 含 null/undefined
 * 检查、私有键品牌校验与 getter 副作用；省去中间值压栈与一次分发。
 */
function readPropertyChain(
  frame: VMFrame,
  base: Value,
  firstKey: PropertyKey,
  firstIsPrivate: boolean,
  secondKey: PropertyKey,
  secondIsPrivate: boolean,
): Value {
  const mid = readIndexValue(frame, base, firstKey, firstIsPrivate);
  return readIndexValue(frame, mid, secondKey, secondIsPrivate);
}

// 属性链两级读取：`slot.k1.k2`（464）。
OP_HANDLERS[464] = (ctx) => {
  const { frame, reader, module } = ctx;
  const slot = reader.readOperand();
  const firstKeyIndex = reader.readOperand();
  const secondKeyIndex = reader.readOperand();
  const env = frame.environment;
  let base: Value;
  if ((env as object).constructor !== EnvironmentRecord) {
    // 平坦帧：槽位直接存裸值，无 Cell 可解引用（无 TDZ 检查）。
    base = (env as unknown as Value[])[slot]!;
  } else {
    const cell = env[slot]!;
    if (!cell.initialized) throwTdzError();
    base = cell.value;
  }
  const flags = getPrivateKeyFlags(module);
  stPush(
    frame,
    readPropertyChain(
      frame,
      base,
      module.constants[firstKeyIndex] as PropertyKey,
      flags[firstKeyIndex] === 1,
      module.constants[secondKeyIndex] as PropertyKey,
      flags[secondKeyIndex] === 1,
    ),
  );
};

// 属性链两级读取：`slot.obj[key].k`（465）。
OP_HANDLERS[465] = (ctx) => {
  const { frame, reader, module } = ctx;
  const objSlot = reader.readOperand();
  const keySlot = reader.readOperand();
  const keyIndex = reader.readOperand();
  const env = frame.environment;
  let base: Value;
  let firstKey: PropertyKey;
  if ((env as object).constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    base = slots[objSlot]!;
    firstKey = slots[keySlot] as PropertyKey;
  } else {
    const objCell = env[objSlot]!;
    if (!objCell.initialized) throwTdzError();
    base = objCell.value;
    const keyCell = env[keySlot]!;
    if (!keyCell.initialized) throwTdzError();
    firstKey = keyCell.value as PropertyKey;
  }
  const flags = getPrivateKeyFlags(module);
  stPush(
    frame,
    readPropertyChain(
      frame,
      base,
      firstKey,
      isPrivateKeyString(firstKey),
      module.constants[keyIndex] as PropertyKey,
      flags[keyIndex] === 1,
    ),
  );
};

// 属性链两级读取：`stackTop.k1.k2`（466）。
OP_HANDLERS[466] = (ctx) => {
  const { frame, reader, module } = ctx;
  const firstKeyIndex = reader.readOperand();
  const secondKeyIndex = reader.readOperand();
  const base = stPop(frame);
  const flags = getPrivateKeyFlags(module);
  stPush(
    frame,
    readPropertyChain(
      frame,
      base,
      module.constants[firstKeyIndex] as PropertyKey,
      flags[firstKeyIndex] === 1,
      module.constants[secondKeyIndex] as PropertyKey,
      flags[secondKeyIndex] === 1,
    ),
  );
};

OP_HANDLERS[346] = (ctx) => {
  const slots = ctx.frame.environment as unknown as Value[];
  const slot = ctx.reader.readOperand();
  const value = toNumeric(slots[slot]!);
  slots[slot] = typeof value === "bigint" ? value - 1n : value - 1;
};

// SPREAD_ARRAY_LITERAL：编译期把 `MAKE_ARRAY n; SPREAD_TO_ARRAY` 折叠为一条。
// 数组字面量从未逃逸，若 Symbol.iterator 仍是内建实现，展开结果与原数组内容等价，
// 直接复用该数组；否则回退宿主原生展开，保持原型篡改时的可观察语义。
OP_HANDLERS[347] = (ctx) => {
  const { frame } = ctx;
  const arr = stTakeTopArray(frame, ctx.reader.readOperand());
  stPush(frame, isUntamperedArrayIterator(arr) ? arr : [...arr]);
};

/** 解析 switch 跳转表常量 `"min;t0,t1,...,default"`。 */
function parseSwitchTable(raw: string): { min: number; targets: number[] } {
  const sep = raw.indexOf(";");
  return {
    min: Number(raw.slice(0, sep)),
    targets: raw
      .slice(sep + 1)
      .split(",")
      .map(Number),
  };
}

// SWITCH_INT_TABLE：连续整数 case 的一次分发跳转表。
// 操作数 = (slot, constIndex)，常量池项为 `"min;t0,t1,...,default"`（模块绝对偏移）。
// 未命中时保持 reader.pos 不变，由块终结符跳到 defaultOrExit。
OP_HANDLERS[348] = (ctx) => {
  const { frame, rt, module, reader } = ctx;
  // 操作数 = (constIndex)，判别值取自操作数栈顶（PUSH/表达式求值结果），
  // 常量池项为 `"min;t0,t1,...,default"`（模块绝对偏移）。
  // 未命中时保持 reader.pos 不变，由块终结符跳到 defaultOrExit。
  const constIndex = reader.readOperand();
  let table = rt.switchTables[constIndex];
  if (table === undefined) {
    const raw = module.constants[constIndex];
    if (typeof raw !== "string") throw new Error("invalid switch table");
    table = parseSwitchTable(raw);
    rt.switchTables[constIndex] = table;
  }
  const value = stPop(frame);
  if (typeof value === "number" && value >= table.min) {
    const idx = value - table.min;
    if (idx < table.targets.length - 1 && idx === (idx | 0)) {
      reader.pos = table.targets[idx]!;
    }
  }
};

/**
 * 加载期预解码位运算计划（334）与 switch 跳转表（348）。
 *
 * 原先首次执行对应 opcode 时才解析常量池字符串；改在 createRuntime 阶段只扫描
 * 代码中实际引用到的常量索引一次性建好缓存，把解析成本移出首次业务调用，
 * 且不会误解析同形用户字符串。异常仍留给执行期按原语义抛出。
 */
export function precomputeConstantTables(rt: Runtime): void {
  // 只使用数值编号，避免把 isa.ts 的字符串表打进运行时包。
  const BITWISE_CHAIN = 334;
  const SWITCH_INT_TABLE = 348;
  const LOOP_PLAN = 467;
  const { code, constants, targetWidth } = rt.module;
  const operandWidth = rt.module.operandWidth === 1 ? 1 : 2;
  for (let pos = 0; pos + 2 <= code.length;) {
    const op = code[pos]! | (code[pos + 1]! << 8);
    const size = instructionSize(op, targetWidth, operandWidth);
    if (size <= 0) break;
    if (op === BITWISE_CHAIN || op === SWITCH_INT_TABLE || op === LOOP_PLAN) {
      if (size >= (operandWidth === 1 ? 3 : 4)) {
        const idx =
          operandWidth === 1
            ? code[pos + 2]!
            : code[pos + 2]! | (code[pos + 3]! << 8);
        const raw = constants[idx];
        if (typeof raw === "string") {
          try {
            if (op === BITWISE_CHAIN && rt.bitwisePlans[idx] === undefined) {
              rt.bitwisePlans[idx] = compileBitwisePlan(decodeBitwisePlan(raw));
            } else if (
              op === SWITCH_INT_TABLE &&
              rt.switchTables[idx] === undefined
            ) {
              rt.switchTables[idx] = parseSwitchTable(raw);
            } else if (op === LOOP_PLAN && rt.loopPlans[idx] === undefined) {
              rt.loopPlans[idx] = compileLoopPlan(decodeLoopPlan(raw));
            }
          } catch {
            // 非法常量留空，执行期仍按原路径报错。
          }
        }
      }
    }
    pos += size;
  }
}

/** 取 `LOAD_ENTRY_FUNC` 回退解析所需的入口函数名（与 Runtime 注册 nameToFunc 同源）。 */
function entryFunctionName(module: BytecodeModule): string {
  const root = module.functions[0];
  const name =
    root === undefined ? undefined : module.constants[root.nameIndex];
  if (typeof name !== "string") throwInvalidGlobalNameError();
  return name;
}

/**
 * `LOAD_ENTRY_FUNC` 的完整回退解析：与 `LOAD_GLOBAL` 的查找顺序逐项一致
 * （全局词法环境 → nameToFunc → 全局对象属性 → 宿主词法绑定）。
 * 仅在 realm 的全局词法环境不是 Byteveil 创建的带版本 Map 时使用（极少见）。
 */
function resolveEntryGlobalSlow(ctx: OpcodeContext, name: string): void {
  const { rt, frame } = ctx;
  const lex = lookupGlobalLex(rt);
  if (lex !== undefined) {
    const cell = lex.get(name);
    if (cell !== undefined) {
      if (!cell.initialized) throwTdzError();
      stPush(frame, cell.value);
      return;
    }
  }
  const fid = rt.nameToFunc[name];
  if (fid !== undefined) {
    stPush(frame, rt.getGlobalFunction(fid));
    return;
  }
  const globals = rt.globals as Record<string, Value>;
  if (name in globals) {
    // 与 LOAD_GLOBAL 一致：in → 自有属性判定 → Reflect.get，保留 Proxy 可观察语义。
    const receiver = Object.hasOwn(globals, name) ? globals : rt.globalReceiver;
    stPush(frame, Reflect.get(globals, name, receiver) as Value);
    return;
  }
  const hostLex = readHostLexical(rt, name);
  if (hostLex === LEXICAL_NOT_FOUND) {
    throw new ReferenceError(name + " is not defined");
  }
  stPush(frame, hostLex as Value);
}

// LOAD_ENTRY_FUNC：编译期确认名字就是模块入口函数名（nameToFunc 命中 fid 0），
// 典型场景是顶层函数的递归自调用。运行时只需守卫 realm 全局词法环境不遮蔽该名：
// - 词法环境不存在（最常见）→ 直接压入缓存的入口函数句柄；
// - 词法环境存在 → 按共享版本号确认入口名未登记词法绑定时同样直达；若已遮蔽
//   （含 TDZ）则返回词法绑定值，与 LOAD_GLOBAL 语义一致。
// 宿主改写 globalThis[入口名] 本就不被原 LOAD_GLOBAL 观察（nameToFunc 优先），
// 因此这里不引入新的可观察差异。
/** 解析并压入入口函数句柄（LOAD_ENTRY_FUNC 与融合调用共用）。 */
function pushEntryFunc(ctx: OpcodeContext): void {
  const { rt, frame } = ctx;
  const globals = rt.globals as Record<symbol, unknown>;
  const rawLex = globals[GLOBAL_LEX_KEY];
  if (rawLex !== undefined) {
    if (!(rawLex instanceof Map)) {
      resolveEntryGlobalSlow(ctx, entryFunctionName(ctx.module));
      return;
    }
    const version = (rawLex as unknown as Record<symbol, unknown>)[
      GLOBAL_LEX_VERSION
    ];
    if (typeof version !== "number") {
      resolveEntryGlobalSlow(ctx, entryFunctionName(ctx.module));
      return;
    }
    if (
      rt.entryUnshadowedLex !== rawLex ||
      rt.entryUnshadowedVersion !== version
    ) {
      const lex = rawLex as Map<string, Cell>;
      const name = entryFunctionName(ctx.module);
      const cell = lex.get(name);
      if (cell !== undefined) {
        if (!cell.initialized) throwTdzError();
        stPush(frame, cell.value);
        return;
      }
      rt.entryUnshadowedLex = rawLex;
      rt.entryUnshadowedVersion = version;
    }
  }
  let handle = rt.entryFuncHandle;
  if (handle === undefined) {
    handle = rt.getGlobalFunction(0);
    rt.entryFuncHandle = handle;
  }
  stPush(frame, handle);
}

OP_HANDLERS[349] = (ctx) => {
  pushEntryFunc(ctx);
};

// RESOLVE_ARRAY_SPREAD：标量替换数组展开守卫。栈顶 count 个值即原数组元素。
// 默认数组迭代器时元素值原样保留（省去内层数组分配、展开与后续属性读取）；
// 被篡改时按原语义从这些元素构造数组、展开，并把结果前 count 个下标值写回栈上。
OP_HANDLERS[350] = (ctx) => {
  const { frame, reader } = ctx;
  const count = reader.readOperand();
  if (hasDefaultArrayIterator()) return;
  const values = stTakeTopArray(frame, count);
  const spread = [...values];
  for (let i = 0; i < count; i++) stPush(frame, spread[i] as Value);
};

// LOAD_WELL_KNOWN_SYMBOL：`load-global "Symbol"; get-property <wellKnown>` 的专化。
// 默认全局对象（globalThis）且无全局词法遮蔽 / 无同名入口函数时：
// - 全局 Symbol 仍是内建构造器 → 直接压入该 well-known 符号（不可变缓存）；
// - 全局 Symbol 被改写 → 用已取到的值做一次属性读取，不重复求值；
// 其它全局环境按 LOAD_GLOBAL + 属性读取的完整语义回退。
OP_HANDLERS[351] = (ctx) => {
  const { rt, frame, reader, module } = ctx;
  const key = module.constants[reader.readOperand()];
  if (typeof key !== "string") throwInvalidGlobalNameError();
  const globals = rt.globals as Record<string, unknown>;
  if (
    globals === (globalThis as object) &&
    (globals as Record<symbol, unknown>)[GLOBAL_LEX_KEY] === undefined &&
    rt.nameToFunc["Symbol"] === undefined &&
    "Symbol" in globals
  ) {
    const base = (globals as { Symbol?: unknown }).Symbol;
    if (base === HOST_SYMBOL_CTOR) {
      stPush(frame, readFastWellKnownSymbol(key));
    } else {
      stPush(frame, readIndexValue(frame, base as Value, key));
    }
    return;
  }
  resolveEntryGlobalSlow(ctx, "Symbol");
  stPush(frame, readIndexValue(frame, stPop(frame), key));
};

// CACHE_BIGINT_CALL：循环不变量 BigInt 调用外提的守卫与缓存。参数槽位由编译
// 期证明在循环内不变且已初始化；全局 BigInt 仍是宿主内建构造器的数据属性
// （用属性描述符检查，避免触发用户 accessor）且参数为原始值时，把
// `BigInt(value)` 结果缓存到目标槽并压入 true；否则不写缓存并压入 false，
// 循环走保留逐轮调用语义的慢路径。
OP_HANDLERS[353] = (ctx) => {
  const { rt, frame, reader } = ctx;
  const bindingSlot = reader.readOperand();
  const targetSlot = reader.readOperand();
  const env = frame.environment as unknown as Record<number, unknown>;
  const cellEnv =
    (frame.environment as object).constructor === EnvironmentRecord;
  const rawBinding = env[bindingSlot];
  let initialized = true;
  let value: Value;
  if (cellEnv) {
    const cell = rawBinding as Cell;
    initialized = cell.initialized === true;
    value = cell.value;
  } else {
    value = rawBinding as Value;
  }
  let fast = false;
  if (initialized && typeof value !== "object" && typeof value !== "function") {
    const globals = rt.globals as Record<string, unknown>;
    if (
      globals === (globalThis as object) &&
      (globals as Record<symbol, unknown>)[GLOBAL_LEX_KEY] === undefined &&
      rt.nameToFunc["BigInt"] === undefined
    ) {
      const desc = Object.getOwnPropertyDescriptor(globalThis, "BigInt");
      if (desc !== undefined && "value" in desc && desc.value === HOST_BIGINT) {
        const rawTarget = env[targetSlot];
        let cached: unknown;
        if (cellEnv) {
          const cell = rawTarget as Cell;
          cached = cell.initialized === true ? cell.value : undefined;
        } else {
          cached = rawTarget;
        }
        if (typeof cached === "bigint") {
          fast = true;
        } else {
          const converted = BigInt(
            value as bigint | number | string | boolean,
          ) as unknown as Value;
          if (cellEnv) {
            const cell = rawTarget as Cell;
            cell.value = converted;
            cell.initialized = true;
          } else {
            (env as unknown as Record<number, Value>)[targetSlot] = converted;
          }
          fast = true;
        }
      }
    }
  }
  stPush(frame, fast);
};

// CALL_SELF：入口函数递归自调用的专化调用（无接收者）。栈 [callee, args…]；
// callee 来自 LOAD_ENTRY_FUNC，未遮蔽时恒为入口函数句柄，直接用模块第 0 个
// 函数的元数据建帧，省去通用 CALL 的句柄判定与实参个数标志解码。
/** 执行入口函数自调用（CALL_SELF 与融合调用共用）：栈顶 argc 个实参 + 被调用者。 */
function finishSelfCall(ctx: OpcodeContext, argc: number): void {
  const { rt, frame, module, frames } = ctx;
  const argv = stTakeTop(frame, argc);
  const callee = stPop(frame);
  if (callee === rt.entryFuncHandle) {
    const fn = module.functions[0]!;
    const flags = fn.flags;
    if ((flags & 4) !== 0) {
      const sp = frame.sp;
      frame.stack[sp] = makeGeneratorObject(
        rt,
        0,
        callee.environment,
        undefined,
        argv,
        callee.brand,
        callee,
        callee.home,
      );
      frame.sp = sp + 1;
    } else if ((flags & 1) !== 0) {
      const sp = frame.sp;
      frame.stack[sp] = rt.spawn(
        0,
        argv,
        bindThis(flags, undefined, rt.globalReceiver),
        callee.environment,
        callee.home,
        undefined,
        callee.brand,
        callee,
      );
      frame.sp = sp + 1;
    } else {
      const thisArg = bindThis(flags, undefined, rt.globalReceiver);
      pushFrame(
        frames,
        module,
        0,
        thisArg,
        argv,
        callee.environment,
        callee.home,
        undefined,
        undefined,
        undefined,
        callee.brand,
        callee,
      );
    }
    return;
  }
  // 慢路径：词法遮蔽等使 callee 不再是入口句柄，按 CALL 完整语义处理。
  if (isHandle(callee)) {
    const fnMeta = module.functions[callee.functionId];
    const flags = fnMeta !== undefined ? fnMeta.flags : 0;
    if ((flags & 4) !== 0) {
      const sp = frame.sp;
      frame.stack[sp] = makeGeneratorObject(
        rt,
        callee.functionId,
        callee.environment,
        undefined,
        argv,
        callee.brand,
        callee,
        callee.home,
      );
      frame.sp = sp + 1;
    } else if ((flags & 1) !== 0) {
      const sp = frame.sp;
      frame.stack[sp] = rt.spawn(
        callee.functionId,
        argv,
        bindThis(flags, undefined, rt.globalReceiver),
        callee.environment,
        callee.home,
        undefined,
        callee.brand,
        callee,
      );
      frame.sp = sp + 1;
    } else {
      const thisArg = bindThis(flags, undefined, rt.globalReceiver);
      pushFrame(
        frames,
        module,
        callee.functionId,
        thisArg,
        argv,
        callee.environment,
        callee.home,
        undefined,
        undefined,
        undefined,
        callee.brand,
        callee,
      );
    }
  } else {
    assertNoDynamicCode(callee);
    const sp = frame.sp;
    frame.stack[sp] = callHost(callee, undefined, argv);
    frame.sp = sp + 1;
  }
}

OP_HANDLERS[354] = (ctx) => {
  finishSelfCall(ctx, ctx.reader.readOperand());
};

// CALL_SELF_LOCAL_SUB_CONST：`LOAD_ENTRY_FUNC; LOAD_LOCAL_SUB_CONST slot k;
// CALL_SELF 1` 的融合形式。顺序照搬展开：先解析入口句柄（遮蔽 / TDZ 语义不变），
// 再读槽减常量（TDZ 检查不变），最后以 1 个实参自调用。
OP_HANDLERS[362] = (ctx) => {
  const slot = ctx.reader.readOperand();
  const constIdx = ctx.reader.readOperand();
  pushEntryFunc(ctx);
  const env = ctx.frame.environment;
  let value: Value;
  if ((env as object).constructor === EnvironmentRecord) {
    const cell = env[slot]!;
    if (!cell.initialized) {
      throwTdzError();
    }
    value = cell.value;
  } else {
    value = (env as unknown as Value[])[slot]!;
  }
  stPushNum(
    ctx.frame,
    (value as number) - (ctx.module.constants[constIdx] as number),
  );
  finishSelfCall(ctx, 1);
};

/**
 * 宿主 realm 全局词法绑定（原生脚本顶层 let / const / class）的桥接。
 *
 * 这些绑定不在全局对象上。编译产物会在同 realm 静态生成一个访问器
 * （`switch (name) { case "x": return x; ... }`）并通过 createRuntime 选项注入，
 * 运行时只调用这段静态代码，不使用 eval / new Function，因此严格 CSP 下仍可读写。
 * 未注入桥接（直接 import createRuntime 的用法）时按普通全局属性语义降级。
 */
function readHostLexical(rt: Runtime, name: string): unknown {
  const bridge = rt.hostLexicalBridge;
  if (bridge === undefined) return LEXICAL_NOT_FOUND;
  try {
    return bridge(name, undefined, false);
  } catch (err) {
    // 名字在宿主词法环境不存在：交给调用方按未解析名 / 普通属性语义处理。
    if (err instanceof ReferenceError) return LEXICAL_NOT_FOUND;
    if (
      typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "ReferenceError"
    ) {
      return LEXICAL_NOT_FOUND;
    }
    throw err;
  }
}

/** 宿主全局词法绑定是否存在（按一次读取探测，与规范 ResolveBinding 顺序一致）。 */
function isHostLexical(rt: Runtime, name: string): boolean {
  return readHostLexical(rt, name) !== LEXICAL_NOT_FOUND;
}

/** 写入宿主全局词法绑定：const 赋值 / TDZ 等异常由静态访问器原生抛出。 */
function writeHostLexical(rt: Runtime, name: string, value: unknown): void {
  const bridge = rt.hostLexicalBridge;
  if (bridge === undefined) return;
  bridge(name, value, true);
}

export function makeGeneratorObject(
  rt: Runtime,
  fid: number,
  env: EnvironmentRecord | undefined,
  thisArg: Value,
  args: Value[],
  brand?: Value,
  callee?: Value,
  home?: object,
) {
  const fnEntry = rt.module.functions[fid];
  const bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
  // 非严格函数的 this 语义：null / undefined 绑定全局对象，原始值装箱。
  // 直接 CALL 生成器函数会绕过 callSync，因此在这里补齐。
  if (fnEntry && (fnEntry.flags & 2) === 0) {
    if (thisArg === undefined || thisArg === null) thisArg = rt.globals;
    else if (typeof thisArg !== "object" && typeof thisArg !== "function")
      thisArg = Object(thisArg);
  }
  // 生成器对象完成（done）后必须释放对 VM 驱动器 gen 的引用：
  // gen 由 run() 创建并闭包持有 rt 与整条帧栈，若让返回的迭代器继续通过
  // step/drive 闭包捕获 gen，用户只要保留已完成的生成器对象，整条帧栈、
  // environment 与 Runtime 就无法回收（原生生成器完成后会释放执行上下文）。
  let gen: Generator<unknown, unknown, unknown> | null;
  let done = false;
  let started = false;
  /** 标记完成并断开对 VM 驱动器的强引用。done 为真后 gen 不会再被访问。 */
  function release(): void {
    done = true;
    gen = null;
  }
  if (bodyOffset > 0) {
    const frames = createBareArray<VMFrame>();
    const actualCallee = callee ?? rt.makeFunction(fid, env, undefined, brand);
    pushFrame(
      frames,
      rt.module,
      fid,
      thisArg,
      args,
      env,
      home,
      undefined,
      undefined,
      undefined,
      brand,
      actualCallee,
    );
    // 只执行 prologue：编译器在 body 起点发射 PAUSE，这一轮驱动会停在那里。
    // 之后丢弃它，用共享 frames 的新驱动继续——帧与 reader 位置都已就绪。
    const prologueGen = run(
      rt,
      fid,
      args,
      thisArg,
      env,
      home,
      undefined,
      undefined,
      undefined,
      frames,
      brand,
      actualCallee,
    );
    prologueGen.next();
    gen = run(
      rt,
      fid,
      args,
      thisArg,
      env,
      home,
      undefined,
      undefined,
      undefined,
      frames,
      brand,
    );
  } else {
    gen = run(
      rt,
      fid,
      args,
      thisArg,
      env,
      home,
      undefined,
      undefined,
      undefined,
      undefined,
      brand,
    );
  }
  // OrdinaryCreateFromConstructor：在参数初始化（prologue）之后才读取函数的
  // prototype 属性，默认参数可以在此时改写它；值不是对象时回退到内建原型。
  const fallbackProto = isAsync(rt.module, fid)
    ? rt.asyncGeneratorObjectProto
    : rt.generatorObjectProto;
  let proto: object = fallbackProto;
  if (callee !== undefined && callee !== null) {
    const candidate = (callee as { prototype?: Value }).prototype;
    if (
      (typeof candidate === "object" && candidate !== null) ||
      typeof candidate === "function"
    ) {
      proto = candidate as object;
    }
  }
  function step(type: "next" | "return" | "throw", value: Value) {
    if (done) {
      return { value: undefined, done: true };
    }
    // 首次 next 之前生成器停在 prologue，此时 return 不应执行函数体。
    if (!started && type === "return") {
      release();
      return { value, done: true };
    }
    started = true;
    let res;
    try {
      if (type === "throw") {
        res = gen!.throw(value);
      } else if (type === "return") {
        // 用普通 resume 送入完成信号，让 VM 的挂起点自己发起 finally 展开。
        res = gen!.next(new ReturnSignal(value));
      } else {
        res = gen!.next(value);
      }
    } catch (err) {
      if (err instanceof ReturnSignal) {
        release();
        return { value: err.value, done: true };
      }
      throw err;
    }
    if (res.done) {
      release();
      return { value: res.value, done: true };
    }
    const marker = res.value as { type?: string; value?: Value } | undefined;
    if (marker && marker.type === "yield") {
      return { value: marker.value, done: false };
    }
    if (marker && marker.type === "yield-star") {
      // yield* 的返回值就是内层迭代器的结果对象，原样交还调用方。
      return marker.value;
    }
    return { value: res.value, done: false };
  }
  if (isAsync(rt.module, fid)) {
    type Request = {
      type: "next" | "return" | "throw";
      value: Value;
      resolve(result: { value: Value; done: boolean }): void;
      reject(error: Value): void;
    };
    const queue: Request[] = [];
    let pumping = false;
    const isSuspend = (v: Value): boolean => {
      const t = v && (v as { type?: string }).type;
      return t === "yield" || t === "yield-raw" || t === "yield-star";
    };
    /**
     * 驱动一次请求，并在挂起 / 完成的那一刻直接 settle 请求。
     * settle 不放回调度层是为了少一次 microtask：tick 顺序与规范中
     * AsyncGeneratorResolve 同步完成 PromiseCapability 的行为一致。
     */
    async function drive(req: Request): Promise<void> {
      const type = req.type;
      let value = req.value;
      /**
       * 结束当前请求，并在同一个微任务里立刻推进下一个排队请求
       * （AsyncGeneratorResumeNext 在完成请求后继续处理队列）。
       * 若延后到 `.finally` 或 `.then` 再泵，挂起期间到达的请求会晚一个 tick。
       */
      const settle = (action: () => void): void => {
        action();
        if (queue.length > 0) pump();
        else pumping = false;
      };
      if (done) {
        if (type === "throw") {
          settle(() => req.reject(value));
          return;
        }
        settle(() =>
          req.resolve({
            value: type === "return" ? value : undefined,
            done: true,
          }),
        );
        return;
      }
      // 首次 next 之前生成器停在 prologue：return 直接完成，throw 直接拒绝，
      // 两者都不执行函数体。
      if (!started && type !== "next") {
        release();
        if (type === "throw") {
          settle(() => req.reject(value));
          return;
        }
        try {
          value = await value;
        } catch (err) {
          settle(() => req.reject(err));
          return;
        }
        settle(() => req.resolve({ value: value, done: true }));
        return;
      }
      started = true;
      // .return(v) 的 v 先 await 再作为 return 完成送入生成器
      // （AsyncGeneratorAwaitReturn）；await 被拒绝时生成器直接完成并拒绝。
      if (type === "return") {
        try {
          value = await value;
        } catch (err) {
          release();
          settle(() => req.reject(err));
          return;
        }
      }
      let res: IteratorResult<unknown, unknown>;
      try {
        if (type === "throw") {
          res = gen!.throw(value);
        } else if (type === "return") {
          // 用普通 resume 送入完成信号，让 VM 的挂起点自己发起 finally 展开。
          res = gen!.next(new ReturnSignal(value));
        } else {
          res = gen!.next(value);
        }
      } catch (err) {
        release();
        if (err instanceof ReturnSignal) {
          settle(() => req.resolve({ value: err.value, done: true }));
        } else {
          settle(() => req.reject(err));
        }
        return;
      }
      const settleThrow = (err: Value): void => {
        release();
        if (err instanceof ReturnSignal) {
          settle(() => req.resolve({ value: err.value, done: true }));
        } else {
          settle(() => req.reject(err));
        }
      };
      // 统一驱动循环：
      //  - 非标记产出 = 内层 await，settle 后恢复生成器；
      //  - yield 标记 = 交付给调用方，值本身要先 await（AsyncGeneratorYield
      //    第 8 步）；await 被拒绝时按 throw 完成送回生成器内部再继续驱动；
      //  - yield-raw / yield-star = 值已按规范处理完毕，原样交付。
      for (;;) {
        if (res.done) {
          release();
          settle(() => req.resolve({ value: res.value, done: true }));
          return;
        }
        const marker = res.value as { type?: string; value?: Value };
        if (isSuspend(marker)) {
          if (marker.type === "yield-star") {
            settle(() => req.resolve(marker.value));
            return;
          }
          if (marker.type === "yield-raw") {
            settle(() => req.resolve({ value: marker.value, done: false }));
            return;
          }
          let yielded: Value;
          try {
            yielded = await marker.value;
          } catch (err) {
            try {
              res = gen!.throw(err);
            } catch (thrown) {
              settleThrow(thrown);
              return;
            }
            continue;
          }
          settle(() => req.resolve({ value: yielded, done: false }));
          return;
        }
        let settled: Value;
        let rejected = false;
        try {
          settled = await res.value;
        } catch (err) {
          rejected = true;
          settled = err;
        }
        try {
          res = rejected ? gen!.throw(settled) : gen!.next(settled);
        } catch (err) {
          settleThrow(err);
          return;
        }
      }
    }
    // 串行驱动队列：当前请求 settle 后才开始下一个，避免并发 next() 在生成器
    // 仍挂起于内层 await 时交错恢复。
    function pump(): void {
      const req = queue.shift();
      if (req === undefined) {
        pumping = false;
        return;
      }
      pumping = true;
      // 正常路径由 drive 内部的 settle 续泵；这里的 catch 只是兜底，
      // 防止内部异常让队列永远停在 pumping 状态。
      void drive(req).catch((err: unknown) => {
        req.reject(err);
        if (queue.length > 0) pump();
        else pumping = false;
      });
    }
    const request = (
      type: "next" | "return" | "throw",
      value: Value,
    ): Promise<{ value: Value; done: boolean }> =>
      new Promise((resolve, reject) => {
        queue.push({ type, value, resolve, reject });
        if (!pumping) {
          pumping = true;
          pump();
        }
      });
    const ait = {
      next: function (v: Value) {
        return request("next", v);
      },
      return: function (v: Value) {
        return request("return", v);
      },
      throw: function (v: Value) {
        return request("throw", v);
      },
    };
    const aitIter = ait as unknown as Record<PropertyKey, Value>;
    aitIter[Symbol.asyncIterator] = function () {
      return ait;
    };
    aitIter[Symbol.iterator] = function () {
      return ait;
    };
    Object.setPrototypeOf(ait, proto);
    return ait;
  }
  const it = {
    next: function (v: Value) {
      return step("next", v);
    },
    return: function (v: Value) {
      return step("return", v);
    },
    throw: function (v: Value) {
      return step("throw", v);
    },
  };
  (it as unknown as Record<PropertyKey, Value>)[Symbol.iterator] = function () {
    return it;
  };
  Object.setPrototypeOf(it, proto);
  return it;
}

export function pushFrame(
  frames: VMFrame[],
  module: BytecodeModule,
  fid: number,
  thisArg: Value,
  argv: Value[],
  captured: EnvironmentRecord | undefined,
  home: object | undefined,
  newTarget: Value,
  startOverride: number | undefined,
  endOverride: number | undefined,
  brand: Value,
  callee?: Value,
) {
  const fn = module.functions[fid];
  if (!fn) {
    throw new Error("Byteveil VM: invalid function index " + fid);
  }
  // 槽位数组用「裸数组 + 直接下标赋值」构造。
  // 1) 不能用 defineProperty 逐槽建：3e5 帧 × 10 槽的微基准是 539ms vs 25ms。
  // 2) 也不能用 fill() 或普通数组的下标赋值：两者在 HOLEY 数组上都走
  //    [[Set]] 并沿原型链查找，会被 Test262 在 Array.prototype/ Object.prototype
  //    上安装的只读数字属性或 setter 拦截（实测抛 TypeError / 栈溢出）。
  //    裸数组的原型链上没有数字属性（见 createBareArray），语义安全。
  // 3) 也不能用 setPrototypeOf(null)：那会让 V8 把元素规范化成字典模式，
  //    每次下标读写都走哈希表（fib 985 → 322 ms 的差距就来自这里）。
  // 4) 代价是槽位上不再有数组方法，因此内部唯一两处数组操作
  //    （arguments 映射的复制、REFRESH_BINDING 的复制）改为手动复制。
  // 5) 环境记录**本身就是**这张槽位数组（`parent` 是数组上的命名属性），
  //    所以每帧只有一次分配，而不是「对象 + 内部数组」两次。
  const localCount = fn.localCount;
  const paramCount = fn.paramCount;
  // flatEnvironment（bit 1024）：编译期已证明槽位不会触发 JS 可见的保护检查，
  // 且字节码只包含 PLAIN_* 或不触碰槽位的指令；环境直接用裸值数组，省掉每帧
  // 逐槽 Cell 对象分配，PLAIN_* 处理器也无需解引用 .value。
  const flatEnv = (fn.flags & 1024) !== 0;
  const cells: EnvironmentRecord = flatEnv
    ? (createBareArray<Value>(localCount) as unknown as EnvironmentRecord)
    : new EnvironmentRecord(captured, localCount);
  if (flatEnv) {
    const values = cells as unknown as Value[];
    for (let i = 0; i < paramCount; i++) {
      values[i] = argv[i]!;
    }
    for (let i = paramCount; i < localCount; i++) {
      values[i] = undefined;
    }
  } else {
    for (let i = 0; i < paramCount; i++) {
      // 参数槽直接以初值建 Cell，省掉「先建空 Cell 再回填」的一次写。
      cells[i] = { value: argv[i], initialized: true };
    }
    for (let i = paramCount; i < localCount; i++) {
      cells[i] = { value: undefined, initialized: false };
    }
  }
  const dynamicHome = home as { __byteveilDynamicHome?: unknown } | undefined;
  const actualHome =
    typeof home === "function" &&
    Object.hasOwn(home, "__byteveilDynamicHome") &&
    dynamicHome?.__byteveilDynamicHome === true
      ? (home as unknown as (thisArg: Value) => Value)(thisArg)
      : home;
  const reader = new BytecodeReader(
    module.code,
    fn.codeOffset + (startOverride || 0),
    fn.codeOffset + (endOverride || fn.codeLength),
  );
  // 预解码后宽度恒为 2（与 BytecodeReader 字段初值一致）；仅回退形态才写，
  // 让热帧读取器保持 operandWidth 常量 2 的隐藏类，V8 可折叠 88 处宽度判断。
  if (module.operandWidth !== 2) reader.operandWidth = module.operandWidth;
  // frames 是裸数组（见 createBareArray）：下标写入不会被原型链拦截，且元素
  // 保持快速模式，省掉 push 带来的方法查找与字典元素退化。
  // 其余可选字段只在非 undefined 时才写入：绝大多数帧不构造器、不箭头、不带
  // brand/newTarget，能保持单一紧凑隐藏类，V8 可折叠对这些字段的
  // 未定义检查，减少每帧的属性初始化开销。
  const newFrame: VMFrame = {
    reader,
    environment: cells,
    stack: createOperandStack(),
    sp: 0,
    thisValue: thisArg,
    args: argv,
    functionId: fid,
    isArrow: (fn.flags & 8) !== 0,
    derived: (fn.flags & 16) !== 0,
    strict: (fn.flags & 2) !== 0,
    // callee 直接随字面量建为自有属性：宿主可能把 Object.prototype.callee
    // 污染成只读或 setter（Test262 10.6-13-a-1），事后赋值会沿原型链失败或被劫持；
    // 同时避免热帧里再走一次条件写入或 defineProperty。
    callee,
    // 派生构造器的 [[thisBindingStatus]]：只有箭头闭包需要从 callee 带走盒子；
    // 普通帧跳过对 callee 的可选属性读取，避免句柄形态差异引发隐藏类多态。
    superThisBox:
      (fn.flags & 16) !== 0
        ? { initialized: false }
        : (fn.flags & 8) !== 0
          ? (
              callee as
                | {
                    __bvSuperThisBox?: {
                      initialized: boolean;
                      frame?: VMFrame;
                    };
                  }
                | undefined
            )?.__bvSuperThisBox
          : undefined,
  };
  if (actualHome !== undefined) newFrame.homeObject = actualHome;
  if (newTarget !== undefined) newFrame.newTarget = newTarget;
  // NO_BRAND 显式表示「这一类不需要品牌」，避免回落到环境对象；
  // 其它情况下沿用历史行为：调用方未传 brand 时以捕获环境作为帧品牌。
  const actualBrand =
    brand === NO_BRAND ? undefined : brand !== undefined ? brand : captured;
  if (actualBrand !== undefined) newFrame.brand = actualBrand;
  // 盒子里回指所属构造器帧：箭头经栈帧无法定位词法外层的构造器（中间可能
  // 夹着任意调用帧，例如迭代器的 return()），只能靠盒子自己记住。
  if (newFrame.superThisBox !== undefined && newFrame.derived) {
    newFrame.superThisBox.frame = newFrame;
  }
  frames[frames.length] = newFrame;
}

/**
 * 同步入口遇到挂起指令时的收口。
 *
 * runSync 只服务非生成器函数，正常字节码里不会出现 AWAIT / YIELD /
 * YIELD_DELEGATE，也不会命中断点暂停。命中说明编译器生成了错误的指令序列，
 * 或调用方用错了入口，属于内部一致性错误，直接抛错而不是静默继续。
 */
function syncSuspend(): never {
  throw new Error("Byteveil VM: synchronous function suspended unexpectedly");
}

// ── 执行循环 ──
// 单一循环 + 显式续点。step() 是普通函数：遇到挂起点就把「续点 + 交付值」写进
// 执行状态后返回；run() 只是把交付值 yield 出去、把恢复值送回来的驱动层；
// runSync() 是不允许挂起的薄包装。
//
// 为什么不再各写一份：yield 只能出现在生成器函数体内，历史上同步变体是把
// 生成器变体的源码用正则改写出来的（曾用 scripts/check-runsync.mjs），改一处
// 缩进就会静默失效。现在挂起语义只表达一次（step 的 return），run 与 runSync
// 共用同一份循环体，不存在「两份实现保持同步」的问题。

/** 挂起续点：恢复时必须先补完挂起点的语义，再继续分发。 */
const RESUME_NONE = 0;
/** AWAIT / YIELD（op 42 / 61）：恢复值压回操作数栈。 */
const RESUME_VALUE = 1;
// 续点 2（yield*）与 3（异步释放）的含义分别由 delegation / resources 特性
// 自己解释，核心不定义这些常量。

/** 解释器执行状态：一次 run / runSync 调用一份，跨挂起存活。 */
interface ExecState extends OpcodeContext {
  /** 上一轮挂起后是否已被恢复；恢复指令在下一条 Opcode 分发之前消费。 */
  hasResume: boolean;
  resumeIsThrow: boolean;
  resumeValue: Value;
  /** 挂起续点，见 RESUME_*。 */
  site: number;
  /** 挂起时原样交给生成器对象协议的值（裸值为 await，标记对象为 yield 变体）。 */
  suspValue: Value;
}

/** 挂起钩子：所有执行状态共享同一份实现（见 createExecState）。 */
function suspendExecState(this: ExecState, site: number, value: Value): void {
  this.site = site;
  this.suspValue = value;
}

/** 按 run / runSync 的参数建一份执行状态（含首个帧的压栈）。 */
function createExecState(
  rt: Runtime,
  functionId: number,
  args: Value[],
  thisValue: Value,
  captured?: EnvironmentRecord | undefined,
  home?: object | undefined,
  newTarget?: Value,
  startOverride?: number | undefined,
  endOverride?: number | undefined,
  existingFrames?: VMFrame[] | undefined,
  brand?: Value,
  callee?: Value,
): ExecState {
  const module = rt.module;
  const frames = existingFrames ?? createBareArray<VMFrame>();
  if (!existingFrames) {
    const fn = module.functions[functionId];
    pushFrame(
      frames,
      module,
      functionId,
      bindThis(fn ? fn.flags : 0, thisValue, rt.globalReceiver),
      args,
      captured,
      home,
      newTarget,
      startOverride,
      endOverride,
      brand,
      callee,
    );
  }
  const topFrame = frames.length > 0 ? frames[frames.length - 1]! : undefined;
  const vm: ExecState = {
    rt,
    module,
    frames,
    frame: topFrame as VMFrame,
    reader: topFrame
      ? topFrame.reader
      : (undefined as unknown as BytecodeReader),
    returnValue: undefined,
    hasResume: false,
    resumeIsThrow: false,
    resumeValue: undefined,
    site: RESUME_NONE,
    suspValue: undefined,
    // 共享同一个函数对象：挂起只在冷路径触发，没必要为每个执行状态分配一份闭包。
    suspend: suspendExecState,
  };
  return vm;
}

/**
 * 位运算复合赋值的公共实现（BIT_*_ACCUMULATE_LOCAL 共用）。
 *
 * 顺序与展开形态 `load-local2; binary <bitop>; store-local` 逐项一致：
 * 读两槽（TDZ）→ 位运算（数字 / BigInt 交给 JS 原生语义）→ 检查 first 的
 * constant / fnNameBinding / tdz → 写回。op 参数 0..5 对应 & | ^ << >> >>>。
 */
function bitAccumLocal(frame: VMFrame, r: BytecodeReader, op: number): void {
  let aIdx: number, bIdx: number;
  if (r.operandWidth === 2) {
    const posA = r.pos;
    r.pos = posA + 2;
    aIdx = r.bytes[posA]! | (r.bytes[posA + 1]! << 8);
    const posB = r.pos;
    r.pos = posB + 2;
    bIdx = r.bytes[posB]! | (r.bytes[posB + 1]! << 8);
  } else {
    aIdx = r.readOperand();
    bIdx = r.readOperand();
  }
  const ca = frame.environment[aIdx]!;
  const cb = frame.environment[bIdx]!;
  if (!ca.initialized || !cb.initialized) {
    throwTdzError();
  }
  const a = ca.value as number;
  const b = cb.value as number;
  let next: number;
  switch (op) {
    case 0:
      next = a & b;
      break;
    case 1:
      next = a | b;
      break;
    case 2:
      next = a ^ b;
      break;
    case 3:
      next = a << b;
      break;
    case 4:
      next = a >> b;
      break;
    default:
      next = a >>> b;
      break;
  }
  if (ca.constant === true) {
    throwConstAssignError();
  }
  if (ca.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
    return;
  }
  if (ca.tdz === true && !ca.initialized) {
    throwTdzError();
  }
  ca.value = next;
  ca.initialized = true;
}

/**
 * 位运算常量累加的公共实现（BIT_*_CONST_ACCUMULATE_LOCAL 共用）。
 *
 * 顺序与展开形态 `load-local; BINARY_CONST <bitop> k; store-local` 逐项一致：
 * 读槽（TDZ）→ 取常量 → 位运算 → 检查 constant / fnNameBinding / tdz → 写回。
 * op 参数 0..5 对应 & | ^ << >> >>>，常量下标是第二个 u16 操作数。
 */
function bitAccumConst(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  op: number,
): void {
  const slot = r.readOperand();
  const cell = frame.environment[slot]!;
  if (!cell.initialized) {
    throwTdzError();
  }
  const a = cell.value as number;
  const b = module.constants[r.readOperand()!] as number;
  let next: number;
  switch (op) {
    case 0:
      next = a & b;
      break;
    case 1:
      next = a | b;
      break;
    case 2:
      next = a ^ b;
      break;
    case 3:
      next = a << b;
      break;
    case 4:
      next = a >> b;
      break;
    default:
      next = a >>> b;
      break;
  }
  if (cell.constant === true) {
    throwConstAssignError();
  }
  if (cell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
    return;
  }
  if (cell.tdz === true && !cell.initialized) {
    throwTdzError();
  }
  cell.value = next;
  cell.initialized = true;
}

/**
 * 槽位-常量有序比较（`>` / `>=`）辅助：读槽（TDZ 检查）→ 取常量 →
 * 原生 JS 比较 → 为假时按短 / 长形态跳转。直接使用 `>` / `>=` 而不是反转
 * `<=` / `<` 的分支，保证 NaN、字符串与对象 ToPrimitive 语义与原生完全一致。
 */
function cmpLocalConstGreater(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  orEqual: boolean,
  isShort: boolean,
): void {
  const slot = r.readOperand();
  const cell = frame.environment[slot]!;
  if (!cell.initialized) {
    throwTdzError();
  }
  const bound = module.constants[r.readOperand()] as number;
  const value = cell.value as number;
  const result = orEqual ? value >= bound : value > bound;
  if (isShort) {
    const pos = r.pos;
    r.pos = pos + 1;
    const rel = (r.bytes[pos]! << 24) >> 24;
    if (!result) {
      r.pos = r.pos + rel;
    }
  } else {
    const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
    if (!result) {
      r.pos = target;
    }
  }
}

/**
 * 平坦帧（裸值数组环境）版本的槽位-常量有序比较短跳转。
 * 编译期已证明函数 constFree + tdzFree，槽位无需 TDZ 检查。
 */
function plainCmpLocalConstGreater(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  orEqual: boolean,
): void {
  const slot = r.readOperand();
  const bound = module.constants[r.readOperand()] as number;
  const value = (frame.environment as unknown as Value[])[slot]! as number;
  const result = orEqual ? value >= bound : value > bound;
  const pos = r.pos;
  r.pos = pos + 1;
  const rel = (r.bytes[pos]! << 24) >> 24;
  if (!result) {
    r.pos = r.pos + rel;
  }
}

/**
 * 槽位-常量相等比较辅助：读槽（非平坦帧做 TDZ 检查）→ 取常量 →
 * 原生 JS 相等比较 → 为假时按短 / 长形态跳转。
 */
function cmpLocalConstEquality(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  operator: "===" | "!==" | "==" | "!=",
  isShort: boolean,
  plain: boolean,
): void {
  const slot = r.readOperand();
  let value: Value;
  if (plain) {
    value = (frame.environment as unknown as Value[])[slot]!;
  } else {
    const cell = frame.environment[slot]!;
    if (!cell.initialized) {
      throwTdzError();
    }
    value = cell.value;
  }
  const expected = module.constants[r.readOperand()];
  let result: boolean;
  if (operator === "===") {
    result = value === expected;
  } else if (operator === "!==") {
    result = value !== expected;
  } else if (operator === "==") {
    result = value == expected;
  } else {
    result = value != expected;
  }
  if (isShort) {
    const pos = r.pos;
    r.pos = pos + 1;
    const rel = (r.bytes[pos]! << 24) >> 24;
    if (!result) {
      r.pos = r.pos + rel;
    }
  } else {
    const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
    if (!result) {
      r.pos = target;
    }
  }
}

/**
 * 回边融合辅助（LOCALS 版）：`slot += 1` 后与另一个槽位比较，为真则跳转（继续循环）。
 * isShort 为 true 时读 i8 相对偏移，为 false 时读绝对目标。
 */
function incCmpLocals(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  cmp: (a: number, b: number) => boolean,
  isShort: boolean,
): void {
  const slot = r.readOperand();
  const cell = frame.environment[slot]!;
  if (!cell.initialized) {
    throwTdzError();
  }
  const numeric = toNumeric(cell.value);
  if (cell.constant === true) {
    throwConstAssignError();
  }
  if (cell.fnNameBinding === true) {
    if (frame.strict) {
      throwConstAssignError();
    }
    return;
  } else if (cell.tdz === true && !cell.initialized) {
    throwTdzError();
  } else {
    cell.value = typeof numeric === "bigint" ? numeric + 1n : numeric + 1;
    cell.initialized = true;
  }
  const second = frame.environment[r.readOperand()]!;
  if (!second.initialized) {
    throwTdzError();
  }
  if (isShort) {
    const pos = r.pos;
    r.pos = pos + 1;
    const rel = (r.bytes[pos]! << 24) >> 24;
    if (cmp(cell.value as number, second.value as number)) {
      r.pos = r.pos + rel;
    }
  } else {
    const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
    if (cmp(cell.value as number, second.value as number)) {
      r.pos = target;
    }
  }
}

/**
 * 回边融合辅助（LOCAL_PROP 版）：`slot += 1` 后与 `second[key]` 比较，为真则跳转（继续循环）。
 */
function incCmpLocalsProp(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  cmp: (a: number, b: number) => boolean,
  isShort: boolean,
): void {
  const slot = r.readOperand();
  const cell = frame.environment[slot]!;
  if (!cell.initialized) {
    throwTdzError();
  }
  const numeric = toNumeric(cell.value);
  if (cell.constant === true) {
    throwConstAssignError();
  }
  if (cell.fnNameBinding === true) {
    if (frame.strict) {
      throwConstAssignError();
    }
    return;
  } else if (cell.tdz === true && !cell.initialized) {
    throwTdzError();
  } else {
    cell.value = typeof numeric === "bigint" ? numeric + 1n : numeric + 1;
    cell.initialized = true;
  }
  const second = frame.environment[r.readOperand()]!;
  if (!second.initialized) {
    throwTdzError();
  }
  const key = module.constants[r.readOperand()] as PropertyKey;
  const propVal = (second.value as Record<string | number, unknown>)[
    key as string | number
  ] as number;
  if (isShort) {
    const pos = r.pos;
    r.pos = pos + 1;
    const rel = (r.bytes[pos]! << 24) >> 24;
    if (cmp(cell.value as number, propVal)) {
      r.pos = r.pos + rel;
    }
  } else {
    const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
    if (cmp(cell.value as number, propVal)) {
      r.pos = target;
    }
  }
}

/**
 * 上值复合赋值辅助（局部操作数）：`up = up op local`。
 */
function upvalueAccumulateLocal(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  op: (a: number, b: number) => number,
): void {
  let depth: number, bindingIdx: number, sourceIdx: number;
  if (r.operandWidth === 2) {
    const posa = r.pos;
    r.pos = posa + 2;
    depth = r.bytes[posa]! | (r.bytes[posa + 1]! << 8);
    const posb = r.pos;
    r.pos = posb + 2;
    bindingIdx = r.bytes[posb]! | (r.bytes[posb + 1]! << 8);
    const posc = r.pos;
    r.pos = posc + 2;
    sourceIdx = r.bytes[posc]! | (r.bytes[posc + 1]! << 8);
  } else {
    depth = r.readOperand();
    bindingIdx = r.readOperand();
    sourceIdx = r.readOperand();
  }
  const upCell = resolveCell(frame, depth, bindingIdx);
  const srcCell = frame.environment[sourceIdx]!;
  if (!upCell.initialized || !srcCell.initialized) {
    throwTdzError();
  }
  const next = op(upCell.value as number, srcCell.value as number);
  if (upCell.constant === true) {
    throwConstAssignError();
  }
  if (upCell.fnNameBinding === true) {
    if (frame.strict) {
      throwConstAssignError();
    }
    return;
  }
  if (upCell.tdz === true && !upCell.initialized) {
    throwTdzError();
  }
  upCell.value = next;
  upCell.initialized = true;
}

/**
 * 上值复合赋值辅助（上值操作数）：`up = up op src`（同一深度）。
 */
function upvalueAccumulateUpvalue(
  frame: VMFrame,
  r: BytecodeReader,
  module: BytecodeModule,
  op: (a: number, b: number) => number,
): void {
  let depth: number, bindingIdx: number, sourceIdx: number;
  if (r.operandWidth === 2) {
    const posa = r.pos;
    r.pos = posa + 2;
    depth = r.bytes[posa]! | (r.bytes[posa + 1]! << 8);
    const posb = r.pos;
    r.pos = posb + 2;
    bindingIdx = r.bytes[posb]! | (r.bytes[posb + 1]! << 8);
    const posc = r.pos;
    r.pos = posc + 2;
    sourceIdx = r.bytes[posc]! | (r.bytes[posc + 1]! << 8);
  } else {
    depth = r.readOperand();
    bindingIdx = r.readOperand();
    sourceIdx = r.readOperand();
  }
  const upCell = resolveCell(frame, depth, bindingIdx);
  const srcCell = resolveCell(frame, depth, sourceIdx);
  if (!upCell.initialized || !srcCell.initialized) {
    throwTdzError();
  }
  const next = op(upCell.value as number, srcCell.value as number);
  if (upCell.constant === true) {
    throwConstAssignError();
  }
  if (upCell.fnNameBinding === true) {
    if (frame.strict) {
      throwConstAssignError();
    }
    return;
  }
  if (upCell.tdz === true && !upCell.initialized) {
    throwTdzError();
  }
  upCell.value = next;
  upCell.initialized = true;
}

/**
 * 执行一段字节码，直到结束或挂起。
 *
 * 返回 true 表示整个 VM 已结束（结果在 vm.returnValue）；false 表示挂起，
 * 交付给调用方的值在 vm.suspValue，续点语义由 vm.site 记录 —— 恢复时把
 * 恢复值写进 vm.hasResume / resumeIsThrow / resumeValue 再调用本函数即可。
 */
function step(vm: ExecState): boolean {
  const module = vm.module;
  const frames = vm.frames;
  const constants = module.constants;
  const privateKeyFlags = getPrivateKeyFlags(module);
  let frame = frames[frames.length - 1]!;
  let r = frame.reader;
  /** 累加器：JS 局部变量，V8 可将其寄存器化；仅在帧边界与挂起点落入 frame.acc。 */
  let acc: Value = 0;
  /** 指令计数：防止死循环（如 while(true)）拖死整个进程。 */
  let stepCount = 0;
  const MAX_STEPS = 1_000_000;
  while (frames.length > 0) {
    if (++stepCount > MAX_STEPS) {
      throw new Error(
        `Byteveil VM: execution exceeded ${MAX_STEPS} instructions (possible infinite loop)`,
      );
    }
    if (frames[frames.length - 1] !== frame) {
      frame = frames[frames.length - 1]!;
      r = frame.reader;
      // 跨帧切换时同步处理器上下文，后续分发无需逐条写回。
      vm.frame = frame;
      vm.reader = r;
      // 从目标帧恢复累加器。
      acc = frame.acc ?? 0;
    }
    // 生成器在 body 起点挂起由 PAUSE 指令表达（见 case 190）：主循环不再
    // 每轮比较帧上的暂停偏移。
    if (r.pos >= r.end) {
      frames.length--;
      const ev =
        frame.constructResult !== undefined ? frame.constructResult : undefined;
      if (frames.length > 0) {
        const parent = frames[frames.length - 1]!;
        stPush(parent, ev);
        applySuperCallBind(frame, parent, ev);
        // 恢复调用方帧的累加器：子帧结束后控制权回到父帧，acc 应回到父帧值。
        acc = parent.acc ?? 0;
      } else {
        vm.returnValue = ev;
        return true;
      }
      continue;
    }
    try {
      if (vm.hasResume) {
        // 恢复挂起点：不读取新 Opcode（pos 已停在挂起指令之后），先补完
        // 该挂起点的语义，成功后再回到循环头分发下一条指令。
        const isThrow = vm.resumeIsThrow;
        const value = vm.resumeValue;
        const site = vm.site;
        vm.hasResume = false;
        vm.site = RESUME_NONE;
        // 特性自带恢复钩子时优先交由它补完语义，核心只保留通用续点。
        const resume = vm.rt.resumeSites[site];
        if (resume !== undefined) {
          vm.frame = frame;
          vm.reader = r;
          if (resume(vm, isThrow, value)) return false;
        } else {
          // RESUME_VALUE：await / yield 的恢复值回到操作数栈，异常与完成
          // 信号照常抛给下面的异常分发。
          if (isThrow) throw value;
          if (value instanceof ReturnSignal) throw value;
          stPush(frame, value);
        }
        // 挂起恢复后从帧槽取回累加器（帧未切换，循环顶部的帧变化分支不会执行）。
        acc = frame.acc ?? 0;
        continue;
      }
      const op = r.readOpcode();
      // 热 Opcode 内联在主循环里：省掉一次跨函数间接调用与 ctx 六个字段的
      // 写回，让 V8 能在相邻 case 之间复用寄存器。冷门与可选特性 Opcode
      // 仍走 OP_HANDLERS / featureHandlers（default 分支），保持实现单一来源。
      switch (op) {
        case 1: {
          const idx = r.readOperand();
          if (idx >= constants.length) {
            throw new Error("constant index out of range");
          }
          frame.stack[frame.sp++] = constants[idx];
          break;
        }
        case 2: {
          frame.stack[frame.sp++] = undefined;
          break;
        }
        case 5: {
          let idx5: number;
          if (r.operandWidth === 2) {
            const pos5 = r.pos;
            r.pos = pos5 + 2;
            idx5 = r.bytes[pos5]! | (r.bytes[pos5 + 1]! << 8);
          } else {
            idx5 = r.readOperand();
          }
          const c3 = frame.environment[idx5]!;
          if (!c3.initialized) {
            throwTdzError();
          }
          frame.stack[frame.sp++] = c3.value;
          break;
        }
        case 6: {
          let idx6: number;
          if (r.operandWidth === 2) {
            const pos6 = r.pos;
            r.pos = pos6 + 2;
            idx6 = r.bytes[pos6]! | (r.bytes[pos6 + 1]! << 8);
          } else {
            idx6 = r.readOperand();
          }
          const c4 = frame.environment[idx6]!;
          if (c4.constant === true) {
            throwConstAssignError();
          }
          // 命名函数表达式名称绑定：严格模式抛 TypeError，非严格静默忽略。
          if (c4.fnNameBinding === true) {
            const sp4 = frame.sp;
            const v4 = frame.stack[sp4 - 1];
            frame.sp = sp4 - 1;
            if (frame.strict) {
              throwConstAssignError();
            }
            void v4;
            break;
          }
          if (c4.tdz === true && !c4.initialized) {
            throwTdzError();
          }
          const sp4 = frame.sp;
          if (sp4 < 1) throwStackUnderflowError();
          c4.value = frame.stack[sp4 - 1];
          frame.sp = sp4 - 1;
          c4.initialized = true;
          break;
        }
        case 306: {
          // NULLISH_SELECT：栈 [left, right] → [left ?? right]。
          const sp306 = frame.sp;
          if (sp306 < 2) throwStackUnderflowError();
          const right306 = frame.stack[sp306 - 1];
          const left306 = frame.stack[sp306 - 2];
          frame.stack[sp306 - 2] =
            left306 === null || left306 === undefined ? right306 : left306;
          frame.sp = sp306 - 1;
          break;
        }
        case 307: {
          const k307 = constants[r.readOperand()];
          const sp307 = frame.sp;
          if (sp307 < 1) throwStackUnderflowError();
          frame.stack[sp307 - 1] =
            (frame.stack[sp307 - 1] as any) & (k307 as any);
          break;
        }
        case 308: {
          const k308 = constants[r.readOperand()];
          const sp308 = frame.sp;
          if (sp308 < 1) throwStackUnderflowError();
          frame.stack[sp308 - 1] =
            (frame.stack[sp308 - 1] as any) | (k308 as any);
          break;
        }
        case 309: {
          const k309 = constants[r.readOperand()];
          const sp309 = frame.sp;
          if (sp309 < 1) throwStackUnderflowError();
          frame.stack[sp309 - 1] =
            (frame.stack[sp309 - 1] as any) ^ (k309 as any);
          break;
        }
        case 310: {
          const k310 = constants[r.readOperand()];
          const sp310 = frame.sp;
          if (sp310 < 1) throwStackUnderflowError();
          frame.stack[sp310 - 1] =
            (frame.stack[sp310 - 1] as any) << (k310 as any);
          break;
        }
        case 311: {
          const k311 = constants[r.readOperand()];
          const sp311 = frame.sp;
          if (sp311 < 1) throwStackUnderflowError();
          frame.stack[sp311 - 1] =
            (frame.stack[sp311 - 1] as any) >> (k311 as any);
          break;
        }
        case 312: {
          const k312 = constants[r.readOperand()];
          const sp312 = frame.sp;
          if (sp312 < 1) throwStackUnderflowError();
          frame.stack[sp312 - 1] =
            (frame.stack[sp312 - 1] as any) >>> (k312 as any);
          break;
        }
        case 303: {
          // INIT_CONST_BINDING：声明初始化常量值，不经过操作数栈。
          const slot3 = r.readOperand();
          const constIdx3 = r.readOperand();
          const env303 = frame.environment;
          if (env303.constructor !== EnvironmentRecord) {
            (env303 as unknown as Value[])[slot3] = constants[constIdx3];
            break;
          }
          const cell3 = env303[slot3]!;
          cell3.value = constants[constIdx3];
          cell3.initialized = true;
          break;
        }
        case 304: {
          // INIT_LOCAL_BINDING：先读源槽（TDZ 检查），再写目标槽并标为已初始化。
          const target4 = r.readOperand();
          const source4 = r.readOperand();
          const srcCell4 = frame.environment[source4]!;
          if (!srcCell4.initialized) {
            throwTdzError();
          }
          const dstCell4 = frame.environment[target4]!;
          dstCell4.value = srcCell4.value;
          dstCell4.initialized = true;
          break;
        }
        case 305: {
          // INIT_UNDEFINED_BINDING：声明初始化为 undefined，不经过操作数栈。
          const slot5 = r.readOperand();
          const env305 = frame.environment;
          if (env305.constructor !== EnvironmentRecord) {
            (env305 as unknown as Value[])[slot5] = undefined;
            break;
          }
          const cell5b = env305[slot5]!;
          cell5b.value = undefined;
          cell5b.initialized = true;
          break;
        }
        case 24: {
          // GET_PROPERTY：[base, key] → [value]，保留 getter 与 receiver 语义。
          const sp24 = frame.sp;
          if (sp24 < 2) throwStackUnderflowError();
          const k24 = frame.stack[sp24 - 1];
          const o24 = frame.stack[sp24 - 2];
          if (o24 === null || o24 === undefined) {
            throw new TypeError("cannot read property of " + o24);
          }
          // 快路径：数组索引访问（非负整数键），跳过私有键字符串检查，
          // 直接走 JS 原生数组元素访问（V8 对此有专门优化）。
          // 私有键恒为字符串，数字索引不可能是私有键，故可安全跳过。
          if (typeof k24 !== "string") {
            frame.stack[sp24 - 2] = o24[k24];
            frame.sp = sp24 - 1;
            break;
          }
          // 私有 mangled 成员（__bvP*）：品牌校验。
          if (isPrivateKeyString(k24)) {
            const obj24 = Object(o24);
            let owns24 = Object.prototype.hasOwnProperty.call(obj24, k24);
            let proto24 = Object.getPrototypeOf(obj24);
            while (!owns24 && proto24 !== null) {
              owns24 = Object.prototype.hasOwnProperty.call(proto24, k24);
              proto24 = Object.getPrototypeOf(proto24);
            }
            if (!owns24) {
              const viaBrand24 = readPrivateElementFromBrand(
                frame.brand,
                o24,
                k24,
              );
              if (!viaBrand24.found) {
                throw new TypeError(
                  "Byteveil VM: cannot access private member on non-instance",
                );
              }
              frame.stack[sp24 - 2] = viaBrand24.value;
              frame.sp = sp24 - 1;
              break;
            }
            frame.stack[sp24 - 2] = getPrivateMember(o24, k24);
            frame.sp = sp24 - 1;
            break;
          }
          frame.stack[sp24 - 2] = o24[k24];
          frame.sp = sp24 - 1;
          break;
        }
        case 25: {
          // SET_PROPERTY：[base, key, value] → []，严格模式写入失败抛错。
          const sp25 = frame.sp;
          if (sp25 < 3) throwStackUnderflowError();
          const v25 = frame.stack[sp25 - 1];
          const k25 = frame.stack[sp25 - 2];
          const o25 = frame.stack[sp25 - 3];
          if (o25 === null || o25 === undefined) {
            throw new TypeError("cannot set property of " + o25);
          }
          // 私有 mangled 成员（__bvP*）：品牌校验，非声明类实例抛 TypeError。
          if (isPrivateKeyString(k25)) {
            const obj25 = Object(o25);
            let owns25 = Object.prototype.hasOwnProperty.call(obj25, k25);
            let proto25 = Object.getPrototypeOf(obj25);
            while (!owns25 && proto25 !== null) {
              owns25 = Object.prototype.hasOwnProperty.call(proto25, k25);
              proto25 = Object.getPrototypeOf(proto25);
            }
            if (!owns25) {
              throw new TypeError(
                "Byteveil VM: cannot access private member on non-instance",
              );
            }
          }
          // PutValue：原始值基对象先 ToObject 作目标，但 receiver 仍是原始值本身。
          // 严格帧 + 非空对象直接赋值：与 Reflect.set 的 [[Set]] 语义一致，
          // 失败抛 TypeError，避免 Reflect.set 的固定开销。
          if (
            frame.strict &&
            (typeof o25 === "object" || typeof o25 === "function")
          ) {
            (o25 as Record<PropertyKey, Value>)[k25 as PropertyKey] = v25!;
          } else if (!Reflect.set(Object(o25), k25, v25, o25) && frame.strict) {
            throw new TypeError(
              "Cannot create property '" +
                String(k25) +
                "' on " +
                typeof o25 +
                " '" +
                String(o25) +
                "'",
            );
          }
          frame.sp = sp25 - 3;
          break;
        }
        case 257: {
          // GET_PROPERTY_CONST_LOCAL：`slot = stack[top].value[key]`（get-property-const; store-local 的融合形式）。
          // 操作数：u16/u8 槽位 + u16/u8 常量池下标。从栈顶弹出对象，读取常量键属性，写入目标槽。
          // 栈效应：-1（弹出对象，不压入任何值）。
          const slot257 = r.readOperand();
          const keyIdx257 = r.readOperand();
          const key257 = constants[keyIdx257] as PropertyKey;
          const obj257 = stPop(frame);
          // 与 GET_PROPERTY_CONST 共用属性读取语义（null 检查 / 私有成员品牌校验 / 原始值 receiver）。
          const val257 = readIndexValue(frame, obj257, key257);
          const c257 = frame.environment[slot257]!;
          if (c257.constant === true) {
            throwConstAssignError();
          }
          if (c257.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (c257.tdz === true && !c257.initialized) {
            throwTdzError();
          }
          c257.value = val257;
          c257.initialized = true;
          break;
        }
        case 258: {
          // GET_PROPERTY_LOCAL_CONST_STORE：`target = source.value[key]`（load-local; get-property-const; store-local 的融合形式）。
          // 操作数：u16/u8 目标槽 + u16/u8 源槽 + u16/u8 常量池下标。
          // 从源槽读取对象，读取常量键属性，写入目标槽。栈效应：0。
          const target258 = r.readOperand();
          const source258 = r.readOperand();
          const keyIdx258 = r.readOperand();
          const key258 = constants[keyIdx258] as PropertyKey;
          const srcCell258 = frame.environment[source258]!;
          // 与 LOAD_LOCAL 一致：任何未初始化绑定读取都抛 ReferenceError。
          if (!srcCell258.initialized) {
            throwTdzError();
          }
          // 与 GET_PROPERTY_CONST 共用属性读取语义（null 检查 / 私有成员品牌校验 / 原始值 receiver）。
          const val258 = readIndexValue(frame, srcCell258.value, key258);
          const c258 = frame.environment[target258]!;
          if (c258.constant === true) {
            throwConstAssignError();
          }
          if (c258.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (c258.tdz === true && !c258.initialized) {
            throwTdzError();
          }
          c258.value = val258;
          c258.initialized = true;
          break;
        }
        case 259: {
          // CMP_LESS_THAN_LOCAL_CONST_SHORT：slot < 常量 为假时短跳转。
          let first259Idx: number;
          if (r.operandWidth === 2) {
            const pos259a = r.pos;
            r.pos = pos259a + 2;
            first259Idx = r.bytes[pos259a]! | (r.bytes[pos259a + 1]! << 8);
          } else {
            first259Idx = r.readOperand();
          }
          const const259Idx = r.readOperand();
          const cell259 = frame.environment[first259Idx]!;
          if (!cell259.initialized) {
            throwTdzError();
          }
          const value259 = constants[const259Idx] as number;
          const pos259 = r.pos;
          r.pos = pos259 + 1;
          const rel259 = (r.bytes[pos259]! << 24) >> 24;
          if (!((cell259.value as number) < value259)) {
            r.pos = r.pos + rel259;
          }
          break;
        }
        case 260: {
          // CMP_LESS_THAN_LOCAL_CONST：slot < 常量 为假时绝对跳转。
          let first260Idx: number;
          if (r.operandWidth === 2) {
            const pos260a = r.pos;
            r.pos = pos260a + 2;
            first260Idx = r.bytes[pos260a]! | (r.bytes[pos260a + 1]! << 8);
          } else {
            first260Idx = r.readOperand();
          }
          const const260Idx = r.readOperand();
          const cell260 = frame.environment[first260Idx]!;
          if (!cell260.initialized) {
            throwTdzError();
          }
          const value260 = constants[const260Idx] as number;
          const target260 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((cell260.value as number) < value260)) {
            r.pos = target260;
          }
          break;
        }
        case 261: {
          // CMP_LESS_EQUAL_LOCAL_CONST_SHORT：slot <= 常量 为假时短跳转。
          let first261Idx: number;
          if (r.operandWidth === 2) {
            const pos261a = r.pos;
            r.pos = pos261a + 2;
            first261Idx = r.bytes[pos261a]! | (r.bytes[pos261a + 1]! << 8);
          } else {
            first261Idx = r.readOperand();
          }
          const const261Idx = r.readOperand();
          const cell261 = frame.environment[first261Idx]!;
          if (!cell261.initialized) {
            throwTdzError();
          }
          const value261 = constants[const261Idx] as number;
          const pos261 = r.pos;
          r.pos = pos261 + 1;
          const rel261 = (r.bytes[pos261]! << 24) >> 24;
          if (!((cell261.value as number) <= value261)) {
            r.pos = r.pos + rel261;
          }
          break;
        }
        case 262: {
          // CMP_LESS_EQUAL_LOCAL_CONST：slot <= 常量 为假时绝对跳转。
          let first262Idx: number;
          if (r.operandWidth === 2) {
            const pos262a = r.pos;
            r.pos = pos262a + 2;
            first262Idx = r.bytes[pos262a]! | (r.bytes[pos262a + 1]! << 8);
          } else {
            first262Idx = r.readOperand();
          }
          const const262Idx = r.readOperand();
          const cell262 = frame.environment[first262Idx]!;
          if (!cell262.initialized) {
            throwTdzError();
          }
          const value262 = constants[const262Idx] as number;
          const target262 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((cell262.value as number) <= value262)) {
            r.pos = target262;
          }
          break;
        }
        case 3: {
          frame.stack[frame.sp] = frame.stack[frame.sp - 1];
          frame.sp++;
          break;
        }
        case 4: {
          frame.sp--;
          break;
        }
        case 37: {
          const sp37 = frame.sp;
          if (sp37 < 2) throwStackUnderflowError();
          const rhs37 = frame.stack[sp37 - 1];
          const lhs37 = frame.stack[sp37 - 2];
          frame.stack[sp37 - 2] = lhs37 + rhs37;
          frame.sp = sp37 - 1;
          break;
        }
        case 38: {
          const sp38 = frame.sp;
          if (sp38 < 2) throwStackUnderflowError();
          const rhs38 = frame.stack[sp38 - 1];
          const lhs38 = frame.stack[sp38 - 2];
          frame.stack[sp38 - 2] = (lhs38 as number) - (rhs38 as number);
          frame.sp = sp38 - 1;
          break;
        }
        case 39: {
          const sp39 = frame.sp;
          if (sp39 < 2) throwStackUnderflowError();
          const rhs39 = frame.stack[sp39 - 1];
          const lhs39 = frame.stack[sp39 - 2];
          frame.stack[sp39 - 2] = (lhs39 as number) * (rhs39 as number);
          frame.sp = sp39 - 1;
          break;
        }
        case 40: {
          const sp40 = frame.sp;
          if (sp40 < 2) throwStackUnderflowError();
          const rhs40 = frame.stack[sp40 - 1];
          const lhs40 = frame.stack[sp40 - 2];
          frame.stack[sp40 - 2] = (lhs40 as number) / (rhs40 as number);
          frame.sp = sp40 - 1;
          break;
        }
        case 64: {
          const sp64 = frame.sp;
          if (sp64 < 2) throwStackUnderflowError();
          const rhs64 = frame.stack[sp64 - 1];
          const lhs64 = frame.stack[sp64 - 2];
          frame.stack[sp64 - 2] = lhs64 === rhs64;
          frame.sp = sp64 - 1;
          break;
        }
        case 65: {
          const sp65 = frame.sp;
          if (sp65 < 2) throwStackUnderflowError();
          const rhs65 = frame.stack[sp65 - 1];
          const lhs65 = frame.stack[sp65 - 2];
          frame.stack[sp65 - 2] = (lhs65 as number) < (rhs65 as number);
          frame.sp = sp65 - 1;
          break;
        }
        case 68: {
          const sp68 = frame.sp;
          if (sp68 < 2) throwStackUnderflowError();
          const rhs68 = frame.stack[sp68 - 1];
          const lhs68 = frame.stack[sp68 - 2];
          frame.stack[sp68 - 2] = lhs68 !== rhs68;
          frame.sp = sp68 - 1;
          break;
        }
        case 69: {
          const sp69 = frame.sp;
          if (sp69 < 2) throwStackUnderflowError();
          const rhs69 = frame.stack[sp69 - 1];
          const lhs69 = frame.stack[sp69 - 2];
          frame.stack[sp69 - 2] = lhs69 == rhs69;
          frame.sp = sp69 - 1;
          break;
        }
        case 70: {
          const sp70 = frame.sp;
          if (sp70 < 2) throwStackUnderflowError();
          const rhs70 = frame.stack[sp70 - 1];
          const lhs70 = frame.stack[sp70 - 2];
          frame.stack[sp70 - 2] = lhs70 != rhs70;
          frame.sp = sp70 - 1;
          break;
        }
        case 71: {
          const sp71 = frame.sp;
          if (sp71 < 2) throwStackUnderflowError();
          const rhs71 = frame.stack[sp71 - 1];
          const lhs71 = frame.stack[sp71 - 2];
          frame.stack[sp71 - 2] = (lhs71 as number) > (rhs71 as number);
          frame.sp = sp71 - 1;
          break;
        }
        case 72: {
          const sp72 = frame.sp;
          if (sp72 < 2) throwStackUnderflowError();
          const rhs72 = frame.stack[sp72 - 1];
          const lhs72 = frame.stack[sp72 - 2];
          frame.stack[sp72 - 2] = (lhs72 as number) <= (rhs72 as number);
          frame.sp = sp72 - 1;
          break;
        }
        case 73: {
          const sp73 = frame.sp;
          if (sp73 < 2) throwStackUnderflowError();
          const rhs73 = frame.stack[sp73 - 1];
          const lhs73 = frame.stack[sp73 - 2];
          frame.stack[sp73 - 2] = (lhs73 as number) >= (rhs73 as number);
          frame.sp = sp73 - 1;
          break;
        }
        case 41: {
          const sp41 = frame.sp;
          if (sp41 < 1) throwStackUnderflowError();
          frame.stack[sp41 - 1] = !frame.stack[sp41 - 1];
          break;
        }
        case 42: {
          const sp42 = frame.sp;
          if (sp42 < 1) throwStackUnderflowError();
          frame.stack[sp42 - 1] = -(frame.stack[sp42 - 1] as number);
          break;
        }
        case 66: {
          const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
          r.pos = target;
          break;
        }
        case 67: {
          const target = module.targetWidth === 2 ? r.readU16() : r.readU32();
          const sp67 = frame.sp;
          if (sp67 < 1) throwStackUnderflowError();
          if (!frame.stack[sp67 - 1]) r.pos = target;
          frame.sp = sp67 - 1;
          break;
        }
        case 74: {
          // 注意求值顺序：偏移是相对「操作数结束位置」的，必须先读操作数
          // readU8 内部已推进 pos，再取 r.pos；写成 r.pos + readU8() 会让
          // 左操作数在推进前求值，导致目标少 1 字节。
          const pos74 = r.pos;
          r.pos = pos74 + 1;
          const rel74 = (r.bytes[pos74]! << 24) >> 24;
          r.pos = r.pos + rel74;
          break;
        }
        case 75: {
          const pos75 = r.pos;
          r.pos = pos75 + 1;
          const rel75 = (r.bytes[pos75]! << 24) >> 24;
          const sp75 = frame.sp;
          if (sp75 < 1) throwStackUnderflowError();
          if (!frame.stack[sp75 - 1]) r.pos = r.pos + rel75;
          frame.sp = sp75 - 1;
          break;
        }
        case 133: {
          let ca165Idx: number, cb165Idx: number;
          if (r.operandWidth === 2) {
            const posca165Idx = r.pos;
            r.pos = posca165Idx + 2;
            ca165Idx = r.bytes[posca165Idx]! | (r.bytes[posca165Idx + 1]! << 8);
            const poscb165Idx = r.pos;
            r.pos = poscb165Idx + 2;
            cb165Idx = r.bytes[poscb165Idx]! | (r.bytes[poscb165Idx + 1]! << 8);
          } else {
            ca165Idx = r.readOperand();
            cb165Idx = r.readOperand();
          }
          const ca165 = frame.environment[ca165Idx]!;
          const cb165 = frame.environment[cb165Idx]!;
          if (!ca165.initialized || !cb165.initialized) {
            throwTdzError();
          }
          frame.stack[frame.sp++] =
            (ca165.value as number) + (cb165.value as number);
          break;
        }
        case 134: {
          let ca176Idx: number, cb176Idx: number;
          if (r.operandWidth === 2) {
            const posca176Idx = r.pos;
            r.pos = posca176Idx + 2;
            ca176Idx = r.bytes[posca176Idx]! | (r.bytes[posca176Idx + 1]! << 8);
            const poscb176Idx = r.pos;
            r.pos = poscb176Idx + 2;
            cb176Idx = r.bytes[poscb176Idx]! | (r.bytes[poscb176Idx + 1]! << 8);
          } else {
            ca176Idx = r.readOperand();
            cb176Idx = r.readOperand();
          }
          const ca176 = frame.environment[ca176Idx]!;
          const cb176 = frame.environment[cb176Idx]!;
          if (!ca176.initialized || !cb176.initialized) {
            throwTdzError();
          }
          frame.stack[frame.sp++] =
            (ca176.value as number) - (cb176.value as number);
          break;
        }
        case 135: {
          let ca177Idx: number, cb177Idx: number;
          if (r.operandWidth === 2) {
            const posca177Idx = r.pos;
            r.pos = posca177Idx + 2;
            ca177Idx = r.bytes[posca177Idx]! | (r.bytes[posca177Idx + 1]! << 8);
            const poscb177Idx = r.pos;
            r.pos = poscb177Idx + 2;
            cb177Idx = r.bytes[poscb177Idx]! | (r.bytes[poscb177Idx + 1]! << 8);
          } else {
            ca177Idx = r.readOperand();
            cb177Idx = r.readOperand();
          }
          const ca177 = frame.environment[ca177Idx]!;
          const cb177 = frame.environment[cb177Idx]!;
          if (!ca177.initialized || !cb177.initialized) {
            throwTdzError();
          }
          frame.stack[frame.sp++] =
            (ca177.value as number) * (cb177.value as number);
          break;
        }
        case 137: {
          const slot110 = r.readOperand();
          const cell110 = frame.environment[slot110]!;
          if (!cell110.initialized) {
            throwTdzError();
          }
          const value110 = toNumeric(cell110.value);
          const next110: Value =
            typeof value110 === "bigint" ? value110 + 1n : value110 + 1;
          if (cell110.constant === true) {
            throwConstAssignError();
          }
          if (cell110.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cell110.tdz === true && !cell110.initialized) {
            throwTdzError();
          }
          cell110.value = next110;
          cell110.initialized = true;
          break;
        }
        case 138: {
          const slot111 = r.readOperand();
          const cell111 = frame.environment[slot111]!;
          if (!cell111.initialized) {
            throwTdzError();
          }
          const value111 = toNumeric(cell111.value);
          const next111: Value =
            typeof value111 === "bigint" ? value111 - 1n : value111 - 1;
          if (cell111.constant === true) {
            throwConstAssignError();
          }
          if (cell111.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cell111.tdz === true && !cell111.initialized) {
            throwTdzError();
          }
          cell111.value = next111;
          cell111.initialized = true;
          break;
        }
        case 193: {
          // INC_CMP_LESS_THAN_LOCALS_SHORT：slot += 1 后与另一个槽位比较，为真则跳转（继续循环）。自增部分与
          // INCREMENT_LOCAL 逐字一致，比较部分与 CMP_LOCALS 一致。
          let slotIdx193: number;
          if (r.operandWidth === 2) {
            const pos193a = r.pos;
            r.pos = pos193a + 2;
            slotIdx193 = r.bytes[pos193a]! | (r.bytes[pos193a + 1]! << 8);
          } else {
            slotIdx193 = r.readOperand();
          }
          const env193 = frame.environment;
          const isCell193 = env193.constructor === EnvironmentRecord;
          let cell18: Cell | undefined;
          if (isCell193) {
            cell18 = env193[slotIdx193]!;
            if (!cell18.initialized) {
              throwTdzError();
            }
            const numeric18 = toNumeric(cell18.value);
            if (cell18.constant === true) {
              throwConstAssignError();
            }
            if (cell18.fnNameBinding === true) {
              if (frame.strict) {
                throwConstAssignError();
              }
            } else if (cell18.tdz === true && !cell18.initialized) {
              throwTdzError();
            } else {
              cell18.value =
                typeof numeric18 === "bigint" ? numeric18 + 1n : numeric18 + 1;
              cell18.initialized = true;
            }
          } else {
            const slots193 = env193 as unknown as Value[];
            const numeric18 = toNumeric(slots193[slotIdx193]);
            slots193[slotIdx193] =
              typeof numeric18 === "bigint"
                ? numeric18 + 1n
                : (numeric18 as number) + 1;
          }
          let secondIdx193: number;
          if (r.operandWidth === 2) {
            const pos193b = r.pos;
            r.pos = pos193b + 2;
            secondIdx193 = r.bytes[pos193b]! | (r.bytes[pos193b + 1]! << 8);
          } else {
            secondIdx193 = r.readOperand();
          }
          let left193: Value;
          let right193: Value;
          if (isCell193) {
            const second18 = env193[secondIdx193]!;
            if (!second18.initialized) {
              throwTdzError();
            }
            left193 = cell18!.value;
            right193 = second18.value;
          } else {
            const slots193 = env193 as unknown as Value[];
            left193 = slots193[slotIdx193];
            right193 = slots193[secondIdx193];
          }
          const pos193c = r.pos;
          r.pos = pos193c + 1;
          const rel18 = (r.bytes[pos193c]! << 24) >> 24;
          if ((left193 as number) < (right193 as number)) {
            r.pos = r.pos + rel18;
          }
          break;
        }
        case 194: {
          // INC_CMP_LESS_THAN_LOCALS：slot += 1 后与另一个槽位比较，为真则跳转（继续循环）。自增部分与
          // INCREMENT_LOCAL 逐字一致，比较部分与 CMP_LOCALS 一致。
          const slot174 = r.readOperand();
          const cell174 = frame.environment[slot174]!;
          if (!cell174.initialized) {
            throwTdzError();
          }
          const numeric174 = toNumeric(cell174.value);
          if (cell174.constant === true) {
            throwConstAssignError();
          }
          if (cell174.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
          } else if (cell174.tdz === true && !cell174.initialized) {
            throwTdzError();
          } else {
            cell174.value =
              typeof numeric174 === "bigint" ? numeric174 + 1n : numeric174 + 1;
            cell174.initialized = true;
          }
          const second174 = frame.environment[r.readOperand()]!;
          if (!second174.initialized) {
            throwTdzError();
          }
          const target174 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if ((cell174.value as number) < (second174.value as number)) {
            r.pos = target174;
          }
          break;
        }
        case 195: {
          // INC_CMP_LESS_EQUAL_LOCALS_SHORT：slot += 1 后与另一个槽位比较，为真则跳转（继续循环）。自增部分与
          // INCREMENT_LOCAL 逐字一致，比较部分与 CMP_LOCALS 一致。
          const slot175 = r.readOperand();
          const cell175 = frame.environment[slot175]!;
          if (!cell175.initialized) {
            throwTdzError();
          }
          const numeric175 = toNumeric(cell175.value);
          if (cell175.constant === true) {
            throwConstAssignError();
          }
          if (cell175.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
          } else if (cell175.tdz === true && !cell175.initialized) {
            throwTdzError();
          } else {
            cell175.value =
              typeof numeric175 === "bigint" ? numeric175 + 1n : numeric175 + 1;
            cell175.initialized = true;
          }
          const second175 = frame.environment[r.readOperand()]!;
          if (!second175.initialized) {
            throwTdzError();
          }
          const pos175 = r.pos;
          r.pos = pos175 + 1;
          const rel175 = (r.bytes[pos175]! << 24) >> 24;
          if ((cell175.value as number) <= (second175.value as number)) {
            r.pos = r.pos + rel175;
          }
          break;
        }
        case 196: {
          // INC_CMP_LESS_EQUAL_LOCALS：slot += 1 后与另一个槽位比较，为真则跳转（继续循环）。自增部分与
          // INCREMENT_LOCAL 逐字一致，比较部分与 CMP_LOCALS 一致。
          const slot1102 = r.readOperand();
          const cell1102 = frame.environment[slot1102]!;
          if (!cell1102.initialized) {
            throwTdzError();
          }
          const numeric1102 = toNumeric(cell1102.value);
          if (cell1102.constant === true) {
            throwConstAssignError();
          }
          if (cell1102.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
          } else if (cell1102.tdz === true && !cell1102.initialized) {
            throwTdzError();
          } else {
            cell1102.value =
              typeof numeric1102 === "bigint"
                ? numeric1102 + 1n
                : numeric1102 + 1;
            cell1102.initialized = true;
          }
          const second1102 = frame.environment[r.readOperand()]!;
          if (!second1102.initialized) {
            throwTdzError();
          }
          const target1102 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if ((cell1102.value as number) <= (second1102.value as number)) {
            r.pos = target1102;
          }
          break;
        }
        case 224: {
          // INC_CMP_GREATER_THAN_LOCALS_SHORT：slot += 1 后与另一个槽位做 > 比较。
          incCmpLocals(frame, r, module, (a, b) => a > b, true);
          break;
        }
        case 225: {
          // INC_CMP_GREATER_THAN_LOCALS：slot += 1 后与另一个槽位做 > 比较。
          incCmpLocals(frame, r, module, (a, b) => a > b, false);
          break;
        }
        case 226: {
          // INC_CMP_GREATER_EQUAL_LOCALS_SHORT：slot += 1 后与另一个槽位做 >= 比较。
          incCmpLocals(frame, r, module, (a, b) => a >= b, true);
          break;
        }
        case 227: {
          // INC_CMP_GREATER_EQUAL_LOCALS：slot += 1 后与另一个槽位做 >= 比较。
          incCmpLocals(frame, r, module, (a, b) => a >= b, false);
          break;
        }
        case 228: {
          // INC_CMP_STRICT_EQUAL_LOCALS_SHORT：slot += 1 后与另一个槽位做 === 比较。
          incCmpLocals(frame, r, module, (a, b) => a === b, true);
          break;
        }
        case 229: {
          // INC_CMP_STRICT_EQUAL_LOCALS：slot += 1 后与另一个槽位做 === 比较。
          incCmpLocals(frame, r, module, (a, b) => a === b, false);
          break;
        }
        case 230: {
          // INC_CMP_STRICT_NOT_EQUAL_LOCALS_SHORT：slot += 1 后与另一个槽位做 !== 比较。
          incCmpLocals(frame, r, module, (a, b) => a !== b, true);
          break;
        }
        case 231: {
          // INC_CMP_STRICT_NOT_EQUAL_LOCALS：slot += 1 后与另一个槽位做 !== 比较。
          incCmpLocals(frame, r, module, (a, b) => a !== b, false);
          break;
        }
        case 232: {
          // INC_CMP_LOOSE_EQUAL_LOCALS_SHORT：slot += 1 后与另一个槽位做 == 比较。
          incCmpLocals(frame, r, module, (a, b) => a == b, true);
          break;
        }
        case 233: {
          // INC_CMP_LOOSE_EQUAL_LOCALS：slot += 1 后与另一个槽位做 == 比较。
          incCmpLocals(frame, r, module, (a, b) => a == b, false);
          break;
        }
        case 234: {
          // INC_CMP_LOOSE_NOT_EQUAL_LOCALS_SHORT：slot += 1 后与另一个槽位做 != 比较。
          incCmpLocals(frame, r, module, (a, b) => a != b, true);
          break;
        }
        case 235: {
          // INC_CMP_LOOSE_NOT_EQUAL_LOCALS：slot += 1 后与另一个槽位做 != 比较。
          incCmpLocals(frame, r, module, (a, b) => a != b, false);
          break;
        }
        case 236: {
          // INC_CMP_GREATER_THAN_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 做 > 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a > b, true);
          break;
        }
        case 237: {
          // INC_CMP_GREATER_THAN_LOCAL_PROP：slot += 1 后与 second[key] 做 > 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a > b, false);
          break;
        }
        case 238: {
          // INC_CMP_GREATER_EQUAL_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 做 >= 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a >= b, true);
          break;
        }
        case 239: {
          // INC_CMP_GREATER_EQUAL_LOCAL_PROP：slot += 1 后与 second[key] 做 >= 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a >= b, false);
          break;
        }
        case 240: {
          // INC_CMP_STRICT_EQUAL_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 做 === 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a === b, true);
          break;
        }
        case 241: {
          // INC_CMP_STRICT_EQUAL_LOCAL_PROP：slot += 1 后与 second[key] 做 === 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a === b, false);
          break;
        }
        case 242: {
          // INC_CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 做 !== 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a !== b, true);
          break;
        }
        case 243: {
          // INC_CMP_STRICT_NOT_EQUAL_LOCAL_PROP：slot += 1 后与 second[key] 做 !== 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a !== b, false);
          break;
        }
        case 244: {
          // INC_CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 做 == 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a == b, true);
          break;
        }
        case 245: {
          // INC_CMP_LOOSE_EQUAL_LOCAL_PROP：slot += 1 后与 second[key] 做 == 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a == b, false);
          break;
        }
        case 246: {
          // INC_CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 做 != 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a != b, true);
          break;
        }
        case 247: {
          // INC_CMP_LOOSE_NOT_EQUAL_LOCAL_PROP：slot += 1 后与 second[key] 做 != 比较。
          incCmpLocalsProp(frame, r, module, (a, b) => a != b, false);
          break;
        }
        case 248: {
          // SUB_ACCUMULATE_UPVALUE_LOCAL：up = up - local。
          upvalueAccumulateLocal(frame, r, module, (a, b) => a - b);
          break;
        }
        case 249: {
          // MUL_ACCUMULATE_UPVALUE_LOCAL：up = up * local。
          upvalueAccumulateLocal(frame, r, module, (a, b) => a * b);
          break;
        }
        case 250: {
          // DIV_ACCUMULATE_UPVALUE_LOCAL：up = up / local。
          upvalueAccumulateLocal(frame, r, module, (a, b) => a / b);
          break;
        }
        case 251: {
          // MOD_ACCUMULATE_UPVALUE_LOCAL：up = up % local。
          upvalueAccumulateLocal(frame, r, module, (a, b) => a % b);
          break;
        }
        case 252: {
          // SUB_ACCUMULATE_UPVALUE_UPVALUE：up = up - src。
          upvalueAccumulateUpvalue(frame, r, module, (a, b) => a - b);
          break;
        }
        case 253: {
          // MUL_ACCUMULATE_UPVALUE_UPVALUE：up = up * src。
          upvalueAccumulateUpvalue(frame, r, module, (a, b) => a * b);
          break;
        }
        case 254: {
          // DIV_ACCUMULATE_UPVALUE_UPVALUE：up = up / src。
          upvalueAccumulateUpvalue(frame, r, module, (a, b) => a / b);
          break;
        }
        case 255: {
          // MOD_ACCUMULATE_UPVALUE_UPVALUE：up = up % src。
          upvalueAccumulateUpvalue(frame, r, module, (a, b) => a % b);
          break;
        }
        case 197: {
          // ADD_ACCUMULATE_MUL_LOCAL：`target = target + first * second`，由
          // `load-local2 target first; load-local second; binary *; binary +;
          // store-local target` 融合而来（matMul 等内环固定形状）。
          // 运行时顺序与展开逐项一致：读三槽（TDZ）→ 乘法（可能触发 valueOf）→
          // 加法 → target 的 constant / fnNameBinding / tdz 检查 → 写回。
          let idx197a: number, idx197b: number, idx197c: number;
          if (r.operandWidth === 2) {
            const pos197a = r.pos;
            r.pos = pos197a + 2;
            idx197a = r.bytes[pos197a]! | (r.bytes[pos197a + 1]! << 8);
            const pos197b = r.pos;
            r.pos = pos197b + 2;
            idx197b = r.bytes[pos197b]! | (r.bytes[pos197b + 1]! << 8);
            const pos197c = r.pos;
            r.pos = pos197c + 2;
            idx197c = r.bytes[pos197c]! | (r.bytes[pos197c + 1]! << 8);
          } else {
            idx197a = r.readOperand();
            idx197b = r.readOperand();
            idx197c = r.readOperand();
          }
          const env197 = frame.environment;
          if (env197.constructor !== EnvironmentRecord) {
            const slots197 = env197 as unknown as Value[];
            slots197[idx197a] =
              (slots197[idx197a] as number) +
              (slots197[idx197b] as number) * (slots197[idx197c] as number);
            break;
          }
          const ca197 = frame.environment[idx197a]!;
          const cb197 = frame.environment[idx197b]!;
          const cc197 = frame.environment[idx197c]!;
          if (!ca197.initialized || !cb197.initialized || !cc197.initialized) {
            throwTdzError();
          }
          const next197 =
            (ca197.value as number) +
            (cb197.value as number) * (cc197.value as number);
          if (ca197.constant === true) {
            throwConstAssignError();
          }
          if (ca197.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (ca197.tdz === true && !ca197.initialized) {
            throwTdzError();
          }
          ca197.value = next197;
          ca197.initialized = true;
          break;
        }
        case 361: {
          // ADD_ACCUMULATE_MUL_CONST_LOCAL：`target = target + first * constants[k]`，由
          // `load-local2 target first; binary-const * k; binary +; store-local target`
          // 融合而来（`s += i * 2` 的固定形状）。
          // 运行时顺序与展开逐项一致：读两槽（TDZ）→ 乘法（可能触发 valueOf）→
          // 加法 → target 的 constant / fnNameBinding / tdz 检查 → 写回。
          let idx361a: number, idx361b: number, idx361k: number;
          if (r.operandWidth === 2) {
            const pos361a = r.pos;
            r.pos = pos361a + 2;
            idx361a = r.bytes[pos361a]! | (r.bytes[pos361a + 1]! << 8);
            const pos361b = r.pos;
            r.pos = pos361b + 2;
            idx361b = r.bytes[pos361b]! | (r.bytes[pos361b + 1]! << 8);
            const pos361k = r.pos;
            r.pos = pos361k + 2;
            idx361k = r.bytes[pos361k]! | (r.bytes[pos361k + 1]! << 8);
          } else {
            idx361a = r.readOperand();
            idx361b = r.readOperand();
            idx361k = r.readOperand();
          }
          const k361 = constants[idx361k] as number;
          const env361 = frame.environment;
          if (env361.constructor !== EnvironmentRecord) {
            const slots361 = env361 as unknown as Value[];
            slots361[idx361a] =
              (slots361[idx361a] as number) +
              (slots361[idx361b] as number) * k361;
            break;
          }
          const ca361 = env361[idx361a]!;
          const cb361 = env361[idx361b]!;
          if (!ca361.initialized || !cb361.initialized) {
            throwTdzError();
          }
          const next361 =
            (ca361.value as number) + (cb361.value as number) * k361;
          if (ca361.constant === true) {
            throwConstAssignError();
          }
          if (ca361.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (ca361.tdz === true && !ca361.initialized) {
            throwTdzError();
          }
          ca361.value = next361;
          ca361.initialized = true;
          break;
        }
        case 189: {
          // INC_CMP_LESS_THAN_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 比较，为真则跳转（继续循环）。
          // 自增部分与
          // INCREMENT_LOCAL 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
          // CMP_LESS_THAN_LOCAL_PROP 一致；两者之间没有可观察点。
          const slot1115 = r.readOperand();
          const env1115 = frame.environment;
          if (env1115.constructor !== EnvironmentRecord) {
            const slots1115 = env1115 as unknown as Value[];
            const numeric1115 = toNumeric(slots1115[slot1115]);
            slots1115[slot1115] =
              typeof numeric1115 === "bigint"
                ? numeric1115 + 1n
                : (numeric1115 as number) + 1;
            const second1115Idx = r.readOperand();
            const key1115Idx = r.readOperand();
            const key1115 = constants[key1115Idx] as PropertyKey;
            const pos1115 = r.pos;
            r.pos = pos1115 + 1;
            const rel1115 = (r.bytes[pos1115]! << 24) >> 24;
            const base1115 = slots1115[second1115Idx];
            const prop1115 =
              privateKeyFlags[key1115Idx] === 0 && base1115 != null
                ? (base1115 as Record<PropertyKey, Value>)[key1115]
                : readIndexValue(frame, base1115, key1115);
            if ((slots1115[slot1115] as number) < (prop1115 as number)) {
              r.pos = r.pos + rel1115;
            }
            break;
          }
          const cell1115 = env1115[slot1115]!;
          if (!cell1115.initialized) {
            throwTdzError();
          }
          const numericCell1115 = toNumeric(cell1115.value);
          if (cell1115.constant === true) {
            throwConstAssignError();
          }
          if (cell1115.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
          } else if (cell1115.tdz === true && !cell1115.initialized) {
            throwTdzError();
          } else {
            cell1115.value =
              typeof numericCell1115 === "bigint"
                ? numericCell1115 + 1n
                : numericCell1115 + 1;
            cell1115.initialized = true;
          }
          const second1115 = env1115[r.readOperand()]!;
          const keyCell1115Idx = r.readOperand();
          const posCell1115 = r.pos;
          r.pos = posCell1115 + 1;
          const relCell1115 = (r.bytes[posCell1115]! << 24) >> 24;
          if (
            compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              cell1115,
              second1115,
              keyCell1115Idx,
              CMP_LT,
            )
          ) {
            r.pos = r.pos + relCell1115;
          }
          break;
        }
        case 190: {
          // INC_CMP_LESS_THAN_LOCAL_PROP：slot += 1 后与 second[key] 比较，为真则跳转（继续循环）。自增部分与
          // INCREMENT_LOCAL 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
          // CMP_LESS_THAN_LOCAL_PROP 一致；两者之间没有可观察点。
          const slot1116 = r.readOperand();
          const cell1116 = frame.environment[slot1116]!;
          if (!cell1116.initialized) {
            throwTdzError();
          }
          const numeric1116 = toNumeric(cell1116.value);
          if (cell1116.constant === true) {
            throwConstAssignError();
          }
          if (cell1116.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
          } else if (cell1116.tdz === true && !cell1116.initialized) {
            throwTdzError();
          } else {
            cell1116.value =
              typeof numeric1116 === "bigint"
                ? numeric1116 + 1n
                : numeric1116 + 1;
            cell1116.initialized = true;
          }
          const second1116 = frame.environment[r.readOperand()]!;
          const key1116Idx = r.readOperand();
          const target1116 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              cell1116,
              second1116,
              key1116Idx,
              CMP_LT,
            )
          ) {
            r.pos = target1116;
          }
          break;
        }
        case 191: {
          // INC_CMP_LESS_EQUAL_LOCAL_PROP_SHORT：slot += 1 后与 second[key] 比较，为真则跳转（继续循环）。自增部分与
          // INCREMENT_LOCAL 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
          // CMP_LESS_EQUAL_LOCAL_PROP 一致；两者之间没有可观察点。
          const slot17 = r.readOperand();
          const cell17 = frame.environment[slot17]!;
          if (!cell17.initialized) {
            throwTdzError();
          }
          const numeric17 = toNumeric(cell17.value);
          if (cell17.constant === true) {
            throwConstAssignError();
          }
          if (cell17.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
          } else if (cell17.tdz === true && !cell17.initialized) {
            throwTdzError();
          } else {
            cell17.value =
              typeof numeric17 === "bigint" ? numeric17 + 1n : numeric17 + 1;
            cell17.initialized = true;
          }
          const second17 = frame.environment[r.readOperand()]!;
          const key17Idx = r.readOperand();
          const pos17 = r.pos;
          r.pos = pos17 + 1;
          const rel17 = (r.bytes[pos17]! << 24) >> 24;
          if (
            compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              cell17,
              second17,
              key17Idx,
              CMP_LE,
            )
          ) {
            r.pos = r.pos + rel17;
          }
          break;
        }
        case 192: {
          // INC_CMP_LESS_EQUAL_LOCAL_PROP：slot += 1 后与 second[key] 比较，为真则跳转（继续循环）。自增部分与
          // INCREMENT_LOCAL 逐字一致（TDZ / 常量 / NFE 名称绑定检查），比较部分与
          // CMP_LESS_EQUAL_LOCAL_PROP 一致；两者之间没有可观察点。
          const slot131 = r.readOperand();
          const cell131 = frame.environment[slot131]!;
          if (!cell131.initialized) {
            throwTdzError();
          }
          const numeric131 = toNumeric(cell131.value);
          if (cell131.constant === true) {
            throwConstAssignError();
          }
          if (cell131.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
          } else if (cell131.tdz === true && !cell131.initialized) {
            throwTdzError();
          } else {
            cell131.value =
              typeof numeric131 === "bigint" ? numeric131 + 1n : numeric131 + 1;
            cell131.initialized = true;
          }
          const second131 = frame.environment[r.readOperand()]!;
          const key131Idx = r.readOperand();
          const target131 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              cell131,
              second131,
              key131Idx,
              CMP_LE,
            )
          ) {
            r.pos = target131;
          }
          break;
        }
        case 139: {
          let firstIdx139: number, secondIdx139: number;
          if (r.operandWidth === 2) {
            const pos139a = r.pos;
            r.pos = pos139a + 2;
            firstIdx139 = r.bytes[pos139a]! | (r.bytes[pos139a + 1]! << 8);
            const pos139b = r.pos;
            r.pos = pos139b + 2;
            secondIdx139 = r.bytes[pos139b]! | (r.bytes[pos139b + 1]! << 8);
          } else {
            firstIdx139 = r.readOperand();
            secondIdx139 = r.readOperand();
          }
          const env139 = frame.environment;
          let first183: Value;
          let second183: Value;
          if (env139.constructor === EnvironmentRecord) {
            const cellA139 = env139[firstIdx139]!;
            const cellB139 = env139[secondIdx139]!;
            if (!cellA139.initialized || !cellB139.initialized) {
              throwTdzError();
            }
            first183 = cellA139.value;
            second183 = cellB139.value;
          } else {
            const slots139 = env139 as unknown as Value[];
            first183 = slots139[firstIdx139];
            second183 = slots139[secondIdx139];
          }
          const pos139c = r.pos;
          r.pos = pos139c + 1;
          const rel183 = (r.bytes[pos139c]! << 24) >> 24;
          if (!((first183 as number) < (second183 as number)))
            r.pos = r.pos + rel183;
          break;
        }
        case 140: {
          let first184Idx: number, second184Idx: number;
          if (r.operandWidth === 2) {
            const posfirst184Idx = r.pos;
            r.pos = posfirst184Idx + 2;
            first184Idx =
              r.bytes[posfirst184Idx]! | (r.bytes[posfirst184Idx + 1]! << 8);
            const possecond184Idx = r.pos;
            r.pos = possecond184Idx + 2;
            second184Idx =
              r.bytes[possecond184Idx]! | (r.bytes[possecond184Idx + 1]! << 8);
          } else {
            first184Idx = r.readOperand();
            second184Idx = r.readOperand();
          }
          const first184 = frame.environment[first184Idx]!;
          const second184 = frame.environment[second184Idx]!;
          if (!first184.initialized || !second184.initialized) {
            throwTdzError();
          }
          const target184 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first184.value as number) < (second184.value as number)))
            r.pos = target184;
          break;
        }
        case 141: {
          let first1104Idx: number, second1104Idx: number;
          if (r.operandWidth === 2) {
            const posfirst1104Idx = r.pos;
            r.pos = posfirst1104Idx + 2;
            first1104Idx =
              r.bytes[posfirst1104Idx]! | (r.bytes[posfirst1104Idx + 1]! << 8);
            const possecond1104Idx = r.pos;
            r.pos = possecond1104Idx + 2;
            second1104Idx =
              r.bytes[possecond1104Idx]! |
              (r.bytes[possecond1104Idx + 1]! << 8);
          } else {
            first1104Idx = r.readOperand();
            second1104Idx = r.readOperand();
          }
          const first1104 = frame.environment[first1104Idx]!;
          const second1104 = frame.environment[second1104Idx]!;
          if (!first1104.initialized || !second1104.initialized) {
            throwTdzError();
          }
          const pos1104 = r.pos;
          r.pos = pos1104 + 1;
          const rel1104 = (r.bytes[pos1104]! << 24) >> 24;
          if (!((first1104.value as number) > (second1104.value as number)))
            r.pos = r.pos + rel1104;
          break;
        }
        case 142: {
          let first1105Idx: number, second1105Idx: number;
          if (r.operandWidth === 2) {
            const posfirst1105Idx = r.pos;
            r.pos = posfirst1105Idx + 2;
            first1105Idx =
              r.bytes[posfirst1105Idx]! | (r.bytes[posfirst1105Idx + 1]! << 8);
            const possecond1105Idx = r.pos;
            r.pos = possecond1105Idx + 2;
            second1105Idx =
              r.bytes[possecond1105Idx]! |
              (r.bytes[possecond1105Idx + 1]! << 8);
          } else {
            first1105Idx = r.readOperand();
            second1105Idx = r.readOperand();
          }
          const first1105 = frame.environment[first1105Idx]!;
          const second1105 = frame.environment[second1105Idx]!;
          if (!first1105.initialized || !second1105.initialized) {
            throwTdzError();
          }
          const target1105 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first1105.value as number) > (second1105.value as number)))
            r.pos = target1105;
          break;
        }
        case 143: {
          let first1127Idx: number, second1127Idx: number;
          if (r.operandWidth === 2) {
            const posfirst1127Idx = r.pos;
            r.pos = posfirst1127Idx + 2;
            first1127Idx =
              r.bytes[posfirst1127Idx]! | (r.bytes[posfirst1127Idx + 1]! << 8);
            const possecond1127Idx = r.pos;
            r.pos = possecond1127Idx + 2;
            second1127Idx =
              r.bytes[possecond1127Idx]! |
              (r.bytes[possecond1127Idx + 1]! << 8);
          } else {
            first1127Idx = r.readOperand();
            second1127Idx = r.readOperand();
          }
          const first1127 = frame.environment[first1127Idx]!;
          const second1127 = frame.environment[second1127Idx]!;
          if (!first1127.initialized || !second1127.initialized) {
            throwTdzError();
          }
          const pos1127 = r.pos;
          r.pos = pos1127 + 1;
          const rel1127 = (r.bytes[pos1127]! << 24) >> 24;
          if (!((first1127.value as number) <= (second1127.value as number)))
            r.pos = r.pos + rel1127;
          break;
        }
        case 144: {
          let first146Idx: number, second146Idx: number;
          if (r.operandWidth === 2) {
            const posfirst146Idx = r.pos;
            r.pos = posfirst146Idx + 2;
            first146Idx =
              r.bytes[posfirst146Idx]! | (r.bytes[posfirst146Idx + 1]! << 8);
            const possecond146Idx = r.pos;
            r.pos = possecond146Idx + 2;
            second146Idx =
              r.bytes[possecond146Idx]! | (r.bytes[possecond146Idx + 1]! << 8);
          } else {
            first146Idx = r.readOperand();
            second146Idx = r.readOperand();
          }
          const first146 = frame.environment[first146Idx]!;
          const second146 = frame.environment[second146Idx]!;
          if (!first146.initialized || !second146.initialized) {
            throwTdzError();
          }
          const target146 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first146.value as number) <= (second146.value as number)))
            r.pos = target146;
          break;
        }
        case 145: {
          let first147Idx: number, second147Idx: number;
          if (r.operandWidth === 2) {
            const posfirst147Idx = r.pos;
            r.pos = posfirst147Idx + 2;
            first147Idx =
              r.bytes[posfirst147Idx]! | (r.bytes[posfirst147Idx + 1]! << 8);
            const possecond147Idx = r.pos;
            r.pos = possecond147Idx + 2;
            second147Idx =
              r.bytes[possecond147Idx]! | (r.bytes[possecond147Idx + 1]! << 8);
          } else {
            first147Idx = r.readOperand();
            second147Idx = r.readOperand();
          }
          const first147 = frame.environment[first147Idx]!;
          const second147 = frame.environment[second147Idx]!;
          if (!first147.initialized || !second147.initialized) {
            throwTdzError();
          }
          const pos147 = r.pos;
          r.pos = pos147 + 1;
          const rel147 = (r.bytes[pos147]! << 24) >> 24;
          if (!((first147.value as number) >= (second147.value as number)))
            r.pos = r.pos + rel147;
          break;
        }
        case 146: {
          let first148Idx: number, second148Idx: number;
          if (r.operandWidth === 2) {
            const posfirst148Idx = r.pos;
            r.pos = posfirst148Idx + 2;
            first148Idx =
              r.bytes[posfirst148Idx]! | (r.bytes[posfirst148Idx + 1]! << 8);
            const possecond148Idx = r.pos;
            r.pos = possecond148Idx + 2;
            second148Idx =
              r.bytes[possecond148Idx]! | (r.bytes[possecond148Idx + 1]! << 8);
          } else {
            first148Idx = r.readOperand();
            second148Idx = r.readOperand();
          }
          const first148 = frame.environment[first148Idx]!;
          const second148 = frame.environment[second148Idx]!;
          if (!first148.initialized || !second148.initialized) {
            throwTdzError();
          }
          const target148 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first148.value as number) >= (second148.value as number)))
            r.pos = target148;
          break;
        }
        case 147: {
          let first149Idx: number, second149Idx: number;
          if (r.operandWidth === 2) {
            const posfirst149Idx = r.pos;
            r.pos = posfirst149Idx + 2;
            first149Idx =
              r.bytes[posfirst149Idx]! | (r.bytes[posfirst149Idx + 1]! << 8);
            const possecond149Idx = r.pos;
            r.pos = possecond149Idx + 2;
            second149Idx =
              r.bytes[possecond149Idx]! | (r.bytes[possecond149Idx + 1]! << 8);
          } else {
            first149Idx = r.readOperand();
            second149Idx = r.readOperand();
          }
          const first149 = frame.environment[first149Idx]!;
          const second149 = frame.environment[second149Idx]!;
          if (!first149.initialized || !second149.initialized) {
            throwTdzError();
          }
          const pos149 = r.pos;
          r.pos = pos149 + 1;
          const rel149 = (r.bytes[pos149]! << 24) >> 24;
          if (!((first149.value as Value) === (second149.value as Value)))
            r.pos = r.pos + rel149;
          break;
        }
        case 148: {
          let first150Idx: number, second150Idx: number;
          if (r.operandWidth === 2) {
            const posfirst150Idx = r.pos;
            r.pos = posfirst150Idx + 2;
            first150Idx =
              r.bytes[posfirst150Idx]! | (r.bytes[posfirst150Idx + 1]! << 8);
            const possecond150Idx = r.pos;
            r.pos = possecond150Idx + 2;
            second150Idx =
              r.bytes[possecond150Idx]! | (r.bytes[possecond150Idx + 1]! << 8);
          } else {
            first150Idx = r.readOperand();
            second150Idx = r.readOperand();
          }
          const first150 = frame.environment[first150Idx]!;
          const second150 = frame.environment[second150Idx]!;
          if (!first150.initialized || !second150.initialized) {
            throwTdzError();
          }
          const target150 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first150.value as Value) === (second150.value as Value)))
            r.pos = target150;
          break;
        }
        case 149: {
          let first151Idx: number, second151Idx: number;
          if (r.operandWidth === 2) {
            const posfirst151Idx = r.pos;
            r.pos = posfirst151Idx + 2;
            first151Idx =
              r.bytes[posfirst151Idx]! | (r.bytes[posfirst151Idx + 1]! << 8);
            const possecond151Idx = r.pos;
            r.pos = possecond151Idx + 2;
            second151Idx =
              r.bytes[possecond151Idx]! | (r.bytes[possecond151Idx + 1]! << 8);
          } else {
            first151Idx = r.readOperand();
            second151Idx = r.readOperand();
          }
          const first151 = frame.environment[first151Idx]!;
          const second151 = frame.environment[second151Idx]!;
          if (!first151.initialized || !second151.initialized) {
            throwTdzError();
          }
          const pos151 = r.pos;
          r.pos = pos151 + 1;
          const rel151 = (r.bytes[pos151]! << 24) >> 24;
          if (!((first151.value as Value) !== (second151.value as Value)))
            r.pos = r.pos + rel151;
          break;
        }
        case 150: {
          let first152Idx: number, second152Idx: number;
          if (r.operandWidth === 2) {
            const posfirst152Idx = r.pos;
            r.pos = posfirst152Idx + 2;
            first152Idx =
              r.bytes[posfirst152Idx]! | (r.bytes[posfirst152Idx + 1]! << 8);
            const possecond152Idx = r.pos;
            r.pos = possecond152Idx + 2;
            second152Idx =
              r.bytes[possecond152Idx]! | (r.bytes[possecond152Idx + 1]! << 8);
          } else {
            first152Idx = r.readOperand();
            second152Idx = r.readOperand();
          }
          const first152 = frame.environment[first152Idx]!;
          const second152 = frame.environment[second152Idx]!;
          if (!first152.initialized || !second152.initialized) {
            throwTdzError();
          }
          const target152 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first152.value as Value) !== (second152.value as Value)))
            r.pos = target152;
          break;
        }
        case 151: {
          let first153Idx: number, second153Idx: number;
          if (r.operandWidth === 2) {
            const posfirst153Idx = r.pos;
            r.pos = posfirst153Idx + 2;
            first153Idx =
              r.bytes[posfirst153Idx]! | (r.bytes[posfirst153Idx + 1]! << 8);
            const possecond153Idx = r.pos;
            r.pos = possecond153Idx + 2;
            second153Idx =
              r.bytes[possecond153Idx]! | (r.bytes[possecond153Idx + 1]! << 8);
          } else {
            first153Idx = r.readOperand();
            second153Idx = r.readOperand();
          }
          const first153 = frame.environment[first153Idx]!;
          const second153 = frame.environment[second153Idx]!;
          if (!first153.initialized || !second153.initialized) {
            throwTdzError();
          }
          const pos153 = r.pos;
          r.pos = pos153 + 1;
          const rel153 = (r.bytes[pos153]! << 24) >> 24;
          if (!((first153.value as Value) == (second153.value as Value)))
            r.pos = r.pos + rel153;
          break;
        }
        case 152: {
          let first154Idx: number, second154Idx: number;
          if (r.operandWidth === 2) {
            const posfirst154Idx = r.pos;
            r.pos = posfirst154Idx + 2;
            first154Idx =
              r.bytes[posfirst154Idx]! | (r.bytes[posfirst154Idx + 1]! << 8);
            const possecond154Idx = r.pos;
            r.pos = possecond154Idx + 2;
            second154Idx =
              r.bytes[possecond154Idx]! | (r.bytes[possecond154Idx + 1]! << 8);
          } else {
            first154Idx = r.readOperand();
            second154Idx = r.readOperand();
          }
          const first154 = frame.environment[first154Idx]!;
          const second154 = frame.environment[second154Idx]!;
          if (!first154.initialized || !second154.initialized) {
            throwTdzError();
          }
          const target154 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first154.value as Value) == (second154.value as Value)))
            r.pos = target154;
          break;
        }
        case 153: {
          let first155Idx: number, second155Idx: number;
          if (r.operandWidth === 2) {
            const posfirst155Idx = r.pos;
            r.pos = posfirst155Idx + 2;
            first155Idx =
              r.bytes[posfirst155Idx]! | (r.bytes[posfirst155Idx + 1]! << 8);
            const possecond155Idx = r.pos;
            r.pos = possecond155Idx + 2;
            second155Idx =
              r.bytes[possecond155Idx]! | (r.bytes[possecond155Idx + 1]! << 8);
          } else {
            first155Idx = r.readOperand();
            second155Idx = r.readOperand();
          }
          const first155 = frame.environment[first155Idx]!;
          const second155 = frame.environment[second155Idx]!;
          if (!first155.initialized || !second155.initialized) {
            throwTdzError();
          }
          const pos155 = r.pos;
          r.pos = pos155 + 1;
          const rel155 = (r.bytes[pos155]! << 24) >> 24;
          if (!((first155.value as Value) != (second155.value as Value)))
            r.pos = r.pos + rel155;
          break;
        }
        case 154: {
          let first156Idx: number, second156Idx: number;
          if (r.operandWidth === 2) {
            const posfirst156Idx = r.pos;
            r.pos = posfirst156Idx + 2;
            first156Idx =
              r.bytes[posfirst156Idx]! | (r.bytes[posfirst156Idx + 1]! << 8);
            const possecond156Idx = r.pos;
            r.pos = possecond156Idx + 2;
            second156Idx =
              r.bytes[possecond156Idx]! | (r.bytes[possecond156Idx + 1]! << 8);
          } else {
            first156Idx = r.readOperand();
            second156Idx = r.readOperand();
          }
          const first156 = frame.environment[first156Idx]!;
          const second156 = frame.environment[second156Idx]!;
          if (!first156.initialized || !second156.initialized) {
            throwTdzError();
          }
          const target156 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (!((first156.value as Value) != (second156.value as Value)))
            r.pos = target156;
          break;
        }
        case 155: {
          let ca157Idx: number, cb157Idx: number;
          if (r.operandWidth === 2) {
            const posca157Idx = r.pos;
            r.pos = posca157Idx + 2;
            ca157Idx = r.bytes[posca157Idx]! | (r.bytes[posca157Idx + 1]! << 8);
            const poscb157Idx = r.pos;
            r.pos = poscb157Idx + 2;
            cb157Idx = r.bytes[poscb157Idx]! | (r.bytes[poscb157Idx + 1]! << 8);
          } else {
            ca157Idx = r.readOperand();
            cb157Idx = r.readOperand();
          }
          const ca157 = frame.environment[ca157Idx]!;
          const cb157 = frame.environment[cb157Idx]!;
          if (!ca157.initialized || !cb157.initialized) {
            throwTdzError();
          }
          frame.stack[frame.sp++] =
            (ca157.value as number) / (cb157.value as number);
          break;
        }
        case 156: {
          let ca158Idx: number, cb158Idx: number;
          if (r.operandWidth === 2) {
            const posca158Idx = r.pos;
            r.pos = posca158Idx + 2;
            ca158Idx = r.bytes[posca158Idx]! | (r.bytes[posca158Idx + 1]! << 8);
            const poscb158Idx = r.pos;
            r.pos = poscb158Idx + 2;
            cb158Idx = r.bytes[poscb158Idx]! | (r.bytes[poscb158Idx + 1]! << 8);
          } else {
            ca158Idx = r.readOperand();
            cb158Idx = r.readOperand();
          }
          const ca158 = frame.environment[ca158Idx]!;
          const cb158 = frame.environment[cb158Idx]!;
          if (!ca158.initialized || !cb158.initialized) {
            throwTdzError();
          }
          frame.stack[frame.sp++] =
            (ca158.value as number) % (cb158.value as number);
          break;
        }
        case 201:
        case 202:
        case 203:
        case 204:
        case 205:
        case 206: {
          // BIT_*_ACCUMULATE_LOCAL：位运算复合赋值，公共实现见 bitAccumLocal。
          bitAccumLocal(frame, r, op - 201);
          break;
        }
        case 207:
        case 208:
        case 209:
        case 210:
        case 211:
        case 212: {
          // BIT_*_CONST_ACCUMULATE_LOCAL：位运算 + 常量，公共实现见 bitAccumConst。
          bitAccumConst(frame, r, module, op - 207);
          break;
        }
        case 167: {
          // GET_PROPERTY_LOCAL_CONST：从槽位读常量键属性。顺序照搬
          // `load-local; get-property-const`：读槽（TDZ）→ null/undefined →
          // 私有 mangled 成员校验 → Reflect.get（receiver 保留原始值）。
          const gpSlot1107 = r.readOperand();
          const gpCell1107 = frame.environment[gpSlot1107]!;
          if (!gpCell1107.initialized) {
            throwTdzError();
          }
          // 显式标注为 Value：否则 null/undefined 检查会把类型收窄成 `{}`，
          // 后面的键控读取过不了类型检查。
          const gpObj1107: Value = gpCell1107.value;
          const gpKey1107Idx = r.readOperand();
          const gpKey1107 = constants[gpKey1107Idx] as PropertyKey;
          if (gpObj1107 === null || gpObj1107 === undefined) {
            throw new TypeError("cannot read property of " + gpObj1107);
          }
          if (privateKeyFlags[gpKey1107Idx] === 1) {
            const o1107 = Object(gpObj1107);
            let owns1107 = Object.prototype.hasOwnProperty.call(
              o1107,
              gpKey1107,
            );
            let p1107 = Object.getPrototypeOf(o1107);
            while (!owns1107 && p1107 !== null) {
              owns1107 = Object.prototype.hasOwnProperty.call(p1107, gpKey1107);
              p1107 = Object.getPrototypeOf(p1107);
            }
            if (!owns1107) {
              const via1107 = readPrivateElementFromBrand(
                frame.brand,
                gpObj1107,
                gpKey1107,
              );
              if (!via1107.found) {
                throw new TypeError(
                  "Byteveil VM: cannot access private member on non-instance",
                );
              }
              frame.stack[frame.sp++] = via1107.value;
              break;
            }
            frame.stack[frame.sp++] = getPrivateMember(gpObj1107, gpKey1107);
            break;
          }
          frame.stack[frame.sp++] = gpObj1107[gpKey1107];
          break;
        }
        case 223: {
          // GET_PROPERTY_LOCAL_DYNAMIC：obj[key]，两个槽位操作数。
          // 顺序：读 obj 槽 → 读 key 槽 → 属性读取（含 null 检查 / 私有成员校验 →
          // Reflect.get，receiver 保留原始值）。与 GET_PROPERTY 语义一致，但
          // 操作数为两个槽位而非栈，少一次分发且中间值不入栈。
          const gpSlot223 = r.readOperand();
          const gpKeySlot223 = r.readOperand();
          const env223 = frame.environment;
          let gpObj223: Value;
          let gpKey223: PropertyKey;
          if ((env223 as object).constructor !== EnvironmentRecord) {
            // 平坦帧：槽位直接存裸值，无 Cell 可解引用（无 TDZ 检查）。
            const slots223 = env223 as unknown as Value[];
            gpObj223 = slots223[gpSlot223]!;
            gpKey223 = slots223[gpKeySlot223] as PropertyKey;
          } else {
            const gpObjCell223 = env223[gpSlot223]!;
            if (!gpObjCell223.initialized) {
              throwTdzError();
            }
            gpObj223 = gpObjCell223.value as Value;
            const gpKeyCell223 = env223[gpKeySlot223]!;
            if (!gpKeyCell223.initialized) {
              throwTdzError();
            }
            gpKey223 = gpKeyCell223.value as PropertyKey;
          }
          if (gpObj223 === null || gpObj223 === undefined) {
            throw new TypeError("cannot read property of " + gpObj223);
          }
          if (isPrivateKeyString(gpKey223)) {
            const obj223 = Object(gpObj223);
            let owns223 = Object.prototype.hasOwnProperty.call(
              obj223,
              gpKey223,
            );
            let proto223 = Object.getPrototypeOf(obj223);
            while (!owns223 && proto223 !== null) {
              owns223 = Object.prototype.hasOwnProperty.call(
                proto223,
                gpKey223,
              );
              proto223 = Object.getPrototypeOf(proto223);
            }
            if (!owns223) {
              const via223 = readPrivateElementFromBrand(
                frame.brand,
                gpObj223,
                gpKey223,
              );
              if (!via223.found) {
                throw new TypeError(
                  "Byteveil VM: cannot access private member on non-instance",
                );
              }
              frame.stack[frame.sp++] = via223.value;
              break;
            }
            frame.stack[frame.sp++] = getPrivateMember(gpObj223, gpKey223);
            break;
          }
          frame.stack[frame.sp++] = gpObj223[gpKey223];
          break;
        }
        case 168: {
          // ADD_ACCUMULATE_LOCAL_INDEX：`target += base[index]`。顺序照搬展开：
          // 读三槽（TDZ）→ 属性读取（含 getter）→ 算术 → target 检查 → 写回。
          let t1108Idx: number, b1108Idx: number;
          if (r.operandWidth === 2) {
            const post1108Idx = r.pos;
            r.pos = post1108Idx + 2;
            t1108Idx = r.bytes[post1108Idx]! | (r.bytes[post1108Idx + 1]! << 8);
            const posb1108Idx = r.pos;
            r.pos = posb1108Idx + 2;
            b1108Idx = r.bytes[posb1108Idx]! | (r.bytes[posb1108Idx + 1]! << 8);
          } else {
            t1108Idx = r.readOperand();
            b1108Idx = r.readOperand();
          }
          const env168 = frame.environment;
          const index168Idx = r.readOperand();
          if (env168.constructor !== EnvironmentRecord) {
            const slots168 = env168 as unknown as Value[];
            slots168[t1108Idx] =
              (slots168[t1108Idx] as number) +
              (readIndexValue(
                frame,
                slots168[b1108Idx],
                slots168[index168Idx],
              ) as number);
            break;
          }
          const t1108 = frame.environment[t1108Idx]!;
          const b1108 = frame.environment[b1108Idx]!;
          const i1108 = frame.environment[index168Idx]!;
          if (!t1108.initialized || !b1108.initialized || !i1108.initialized) {
            throwTdzError();
          }
          const next1108 =
            (t1108.value as number) +
            (readIndexValue(frame, b1108.value, i1108.value) as number);
          if (t1108.constant === true) {
            throwConstAssignError();
          }
          if (t1108.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
            break;
          }
          if (t1108.tdz === true && !t1108.initialized) {
            throwTdzError();
          }
          t1108.value = next1108;
          t1108.initialized = true;
          break;
        }
        case 199: {
          // ADD_ACCUMULATE_UPVALUE_LOCAL：捕获变量 `up = up + local`。
          // 顺序照搬展开（load-up; load-local; binary +; store-up）：
          // 读上值（按 depth 跨环境）与局部槽（TDZ）→ 加法（可能触发 valueOf）
          // → 上值的 constant / fnNameBinding / tdz 检查 → 写回。
          let depth199: number, bindingIdx199: number, sourceIdx199: number;
          if (r.operandWidth === 2) {
            const pos199a = r.pos;
            r.pos = pos199a + 2;
            depth199 = r.bytes[pos199a]! | (r.bytes[pos199a + 1]! << 8);
            const pos199b = r.pos;
            r.pos = pos199b + 2;
            bindingIdx199 = r.bytes[pos199b]! | (r.bytes[pos199b + 1]! << 8);
            const pos199c = r.pos;
            r.pos = pos199c + 2;
            sourceIdx199 = r.bytes[pos199c]! | (r.bytes[pos199c + 1]! << 8);
          } else {
            depth199 = r.readOperand();
            bindingIdx199 = r.readOperand();
            sourceIdx199 = r.readOperand();
          }
          const upCell = resolveCell(frame, depth199, bindingIdx199);
          const srcCell = frame.environment[sourceIdx199]!;
          if (!upCell.initialized || !srcCell.initialized) {
            throwTdzError();
          }
          const next199 = (upCell.value as number) + (srcCell.value as number);
          if (upCell.constant === true) {
            throwConstAssignError();
          }
          if (upCell.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
            break;
          }
          if (upCell.tdz === true && !upCell.initialized) {
            throwTdzError();
          }
          upCell.value = next199;
          upCell.initialized = true;
          break;
        }
        case 200: {
          // ADD_ACCUMULATE_UPVALUE_UPVALUE：同一深度的两个捕获变量 `up = up + src`。
          // 顺序照搬展开（load-up; load-up; binary +; store-up）：读两上值（TDZ）
          // → 加法（可能 valueOf）→ target 写保护检查 → 写回。
          let depth200: number, bindingIdx200: number, sourceIdx200: number;
          if (r.operandWidth === 2) {
            const pos200a = r.pos;
            r.pos = pos200a + 2;
            depth200 = r.bytes[pos200a]! | (r.bytes[pos200a + 1]! << 8);
            const pos200b = r.pos;
            r.pos = pos200b + 2;
            bindingIdx200 = r.bytes[pos200b]! | (r.bytes[pos200b + 1]! << 8);
            const pos200c = r.pos;
            r.pos = pos200c + 2;
            sourceIdx200 = r.bytes[pos200c]! | (r.bytes[pos200c + 1]! << 8);
          } else {
            depth200 = r.readOperand();
            bindingIdx200 = r.readOperand();
            sourceIdx200 = r.readOperand();
          }
          const upCell200 = resolveCell(frame, depth200, bindingIdx200);
          const srcCell200 = resolveCell(frame, depth200, sourceIdx200);
          if (!upCell200.initialized || !srcCell200.initialized) {
            throwTdzError();
          }
          const next200 =
            (upCell200.value as number) + (srcCell200.value as number);
          if (upCell200.constant === true) {
            throwConstAssignError();
          }
          if (upCell200.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
            break;
          }
          if (upCell200.tdz === true && !upCell200.initialized) {
            throwTdzError();
          }
          upCell200.value = next200;
          upCell200.initialized = true;
          break;
        }
        case 169: {
          let t1109Idx: number, b1109Idx: number;
          if (r.operandWidth === 2) {
            const post1109Idx = r.pos;
            r.pos = post1109Idx + 2;
            t1109Idx = r.bytes[post1109Idx]! | (r.bytes[post1109Idx + 1]! << 8);
            const posb1109Idx = r.pos;
            r.pos = posb1109Idx + 2;
            b1109Idx = r.bytes[posb1109Idx]! | (r.bytes[posb1109Idx + 1]! << 8);
          } else {
            t1109Idx = r.readOperand();
            b1109Idx = r.readOperand();
          }
          const t1109 = frame.environment[t1109Idx]!;
          const b1109 = frame.environment[b1109Idx]!;
          const i1109 = frame.environment[r.readOperand()]!;
          if (!t1109.initialized || !b1109.initialized || !i1109.initialized) {
            throwTdzError();
          }
          const next1109 =
            (t1109.value as number) -
            (readIndexValue(frame, b1109.value, i1109.value) as number);
          if (t1109.constant === true) {
            throwConstAssignError();
          }
          if (t1109.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
            break;
          }
          if (t1109.tdz === true && !t1109.initialized) {
            throwTdzError();
          }
          t1109.value = next1109;
          t1109.initialized = true;
          break;
        }
        case 170: {
          let t1110Idx: number, b1110Idx: number;
          if (r.operandWidth === 2) {
            const post1110Idx = r.pos;
            r.pos = post1110Idx + 2;
            t1110Idx = r.bytes[post1110Idx]! | (r.bytes[post1110Idx + 1]! << 8);
            const posb1110Idx = r.pos;
            r.pos = posb1110Idx + 2;
            b1110Idx = r.bytes[posb1110Idx]! | (r.bytes[posb1110Idx + 1]! << 8);
          } else {
            t1110Idx = r.readOperand();
            b1110Idx = r.readOperand();
          }
          const t1110 = frame.environment[t1110Idx]!;
          const b1110 = frame.environment[b1110Idx]!;
          const i1110 = frame.environment[r.readOperand()]!;
          if (!t1110.initialized || !b1110.initialized || !i1110.initialized) {
            throwTdzError();
          }
          const next1110 =
            (t1110.value as number) *
            (readIndexValue(frame, b1110.value, i1110.value) as number);
          if (t1110.constant === true) {
            throwConstAssignError();
          }
          if (t1110.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
            break;
          }
          if (t1110.tdz === true && !t1110.initialized) {
            throwTdzError();
          }
          t1110.value = next1110;
          t1110.initialized = true;
          break;
        }
        case 171: {
          let t1130Idx: number, b1130Idx: number;
          if (r.operandWidth === 2) {
            const post1130Idx = r.pos;
            r.pos = post1130Idx + 2;
            t1130Idx = r.bytes[post1130Idx]! | (r.bytes[post1130Idx + 1]! << 8);
            const posb1130Idx = r.pos;
            r.pos = posb1130Idx + 2;
            b1130Idx = r.bytes[posb1130Idx]! | (r.bytes[posb1130Idx + 1]! << 8);
          } else {
            t1130Idx = r.readOperand();
            b1130Idx = r.readOperand();
          }
          const t1130 = frame.environment[t1130Idx]!;
          const b1130 = frame.environment[b1130Idx]!;
          const i1130 = frame.environment[r.readOperand()]!;
          if (!t1130.initialized || !b1130.initialized || !i1130.initialized) {
            throwTdzError();
          }
          const next1130 =
            (t1130.value as number) /
            (readIndexValue(frame, b1130.value, i1130.value) as number);
          if (t1130.constant === true) {
            throwConstAssignError();
          }
          if (t1130.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
            break;
          }
          if (t1130.tdz === true && !t1130.initialized) {
            throwTdzError();
          }
          t1130.value = next1130;
          t1130.initialized = true;
          break;
        }
        case 172: {
          let t1131Idx: number, b1131Idx: number;
          if (r.operandWidth === 2) {
            const post1131Idx = r.pos;
            r.pos = post1131Idx + 2;
            t1131Idx = r.bytes[post1131Idx]! | (r.bytes[post1131Idx + 1]! << 8);
            const posb1131Idx = r.pos;
            r.pos = posb1131Idx + 2;
            b1131Idx = r.bytes[posb1131Idx]! | (r.bytes[posb1131Idx + 1]! << 8);
          } else {
            t1131Idx = r.readOperand();
            b1131Idx = r.readOperand();
          }
          const t1131 = frame.environment[t1131Idx]!;
          const b1131 = frame.environment[b1131Idx]!;
          const i1131 = frame.environment[r.readOperand()]!;
          if (!t1131.initialized || !b1131.initialized || !i1131.initialized) {
            throwTdzError();
          }
          const next1131 =
            (t1131.value as number) %
            (readIndexValue(frame, b1131.value, i1131.value) as number);
          if (t1131.constant === true) {
            throwConstAssignError();
          }
          if (t1131.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
            break;
          }
          if (t1131.tdz === true && !t1131.initialized) {
            throwTdzError();
          }
          t1131.value = next1131;
          t1131.initialized = true;
          break;
        }
        case 173: {
          // CMP_LESS_THAN_LOCAL_PROP_SHORT：first < second[key] 为假时短跳转。
          let f195Idx: number, s195Idx: number;
          if (r.operandWidth === 2) {
            const posf195Idx = r.pos;
            r.pos = posf195Idx + 2;
            f195Idx = r.bytes[posf195Idx]! | (r.bytes[posf195Idx + 1]! << 8);
            const poss195Idx = r.pos;
            r.pos = poss195Idx + 2;
            s195Idx = r.bytes[poss195Idx]! | (r.bytes[poss195Idx + 1]! << 8);
          } else {
            f195Idx = r.readOperand();
            s195Idx = r.readOperand();
          }
          const k195Idx = r.readOperand();
          const k195 = constants[k195Idx] as PropertyKey;
          const pos195 = r.pos;
          r.pos = pos195 + 1;
          const rel195 = (r.bytes[pos195]! << 24) >> 24;
          const env195 = frame.environment;
          if (env195.constructor !== EnvironmentRecord) {
            const slots195 = env195 as unknown as Value[];
            const base195 = slots195[s195Idx];
            const prop195 =
              privateKeyFlags[k195Idx] === 0 && base195 != null
                ? (base195 as Record<PropertyKey, Value>)[k195]
                : readIndexValue(frame, base195, k195);
            if (!((slots195[f195Idx] as number) < (prop195 as number)))
              r.pos = r.pos + rel195;
            break;
          }
          const f195 = env195[f195Idx]!;
          const s195 = env195[s195Idx]!;
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f195,
              s195,
              k195Idx,
              CMP_LT,
            )
          )
            r.pos = r.pos + rel195;
          break;
        }
        case 174: {
          let f196Idx: number, s196Idx: number;
          if (r.operandWidth === 2) {
            const posf196Idx = r.pos;
            r.pos = posf196Idx + 2;
            f196Idx = r.bytes[posf196Idx]! | (r.bytes[posf196Idx + 1]! << 8);
            const poss196Idx = r.pos;
            r.pos = poss196Idx + 2;
            s196Idx = r.bytes[poss196Idx]! | (r.bytes[poss196Idx + 1]! << 8);
          } else {
            f196Idx = r.readOperand();
            s196Idx = r.readOperand();
          }
          const f196 = frame.environment[f196Idx]!;
          const s196 = frame.environment[s196Idx]!;
          const k196Idx = r.readOperand();
          const target196 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f196,
              s196,
              k196Idx,
              CMP_LT,
            )
          )
            r.pos = target196;
          break;
        }
        case 175: {
          // CMP_GREATER_THAN_LOCAL_PROP_SHORT：first > second[key] 为假时短跳转。
          let f1129Idx: number, s1129Idx: number;
          if (r.operandWidth === 2) {
            const posf1129Idx = r.pos;
            r.pos = posf1129Idx + 2;
            f1129Idx = r.bytes[posf1129Idx]! | (r.bytes[posf1129Idx + 1]! << 8);
            const poss1129Idx = r.pos;
            r.pos = poss1129Idx + 2;
            s1129Idx = r.bytes[poss1129Idx]! | (r.bytes[poss1129Idx + 1]! << 8);
          } else {
            f1129Idx = r.readOperand();
            s1129Idx = r.readOperand();
          }
          const f1129 = frame.environment[f1129Idx]!;
          const s1129 = frame.environment[s1129Idx]!;
          const k1129Idx = r.readOperand();
          const pos1129 = r.pos;
          r.pos = pos1129 + 1;
          const rel1129 = (r.bytes[pos1129]! << 24) >> 24;
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1129,
              s1129,
              k1129Idx,
              CMP_GT,
            )
          )
            r.pos = r.pos + rel1129;
          break;
        }
        case 176: {
          let f197Idx: number, s197Idx: number;
          if (r.operandWidth === 2) {
            const posf197Idx = r.pos;
            r.pos = posf197Idx + 2;
            f197Idx = r.bytes[posf197Idx]! | (r.bytes[posf197Idx + 1]! << 8);
            const poss197Idx = r.pos;
            r.pos = poss197Idx + 2;
            s197Idx = r.bytes[poss197Idx]! | (r.bytes[poss197Idx + 1]! << 8);
          } else {
            f197Idx = r.readOperand();
            s197Idx = r.readOperand();
          }
          const f197 = frame.environment[f197Idx]!;
          const s197 = frame.environment[s197Idx]!;
          const k197Idx = r.readOperand();
          const target197 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f197,
              s197,
              k197Idx,
              CMP_GT,
            )
          )
            r.pos = target197;
          break;
        }
        case 177: {
          // CMP_LESS_EQUAL_LOCAL_PROP_SHORT：first <= second[key] 为假时短跳转。
          let f198Idx: number, s198Idx: number;
          if (r.operandWidth === 2) {
            const posf198Idx = r.pos;
            r.pos = posf198Idx + 2;
            f198Idx = r.bytes[posf198Idx]! | (r.bytes[posf198Idx + 1]! << 8);
            const poss198Idx = r.pos;
            r.pos = poss198Idx + 2;
            s198Idx = r.bytes[poss198Idx]! | (r.bytes[poss198Idx + 1]! << 8);
          } else {
            f198Idx = r.readOperand();
            s198Idx = r.readOperand();
          }
          const f198 = frame.environment[f198Idx]!;
          const s198 = frame.environment[s198Idx]!;
          const k198Idx = r.readOperand();
          const pos198 = r.pos;
          r.pos = pos198 + 1;
          const rel198 = (r.bytes[pos198]! << 24) >> 24;
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f198,
              s198,
              k198Idx,
              CMP_LE,
            )
          )
            r.pos = r.pos + rel198;
          break;
        }
        case 178: {
          let f118Idx: number, s118Idx: number;
          if (r.operandWidth === 2) {
            const posf118Idx = r.pos;
            r.pos = posf118Idx + 2;
            f118Idx = r.bytes[posf118Idx]! | (r.bytes[posf118Idx + 1]! << 8);
            const poss118Idx = r.pos;
            r.pos = poss118Idx + 2;
            s118Idx = r.bytes[poss118Idx]! | (r.bytes[poss118Idx + 1]! << 8);
          } else {
            f118Idx = r.readOperand();
            s118Idx = r.readOperand();
          }
          const f118 = frame.environment[f118Idx]!;
          const s118 = frame.environment[s118Idx]!;
          const k118Idx = r.readOperand();
          const target118 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f118,
              s118,
              k118Idx,
              CMP_LE,
            )
          )
            r.pos = target118;
          break;
        }
        case 179: {
          // CMP_GREATER_EQUAL_LOCAL_PROP_SHORT：first >= second[key] 为假时短跳转。
          let f199Idx: number, s199Idx: number;
          if (r.operandWidth === 2) {
            const posf199Idx = r.pos;
            r.pos = posf199Idx + 2;
            f199Idx = r.bytes[posf199Idx]! | (r.bytes[posf199Idx + 1]! << 8);
            const poss199Idx = r.pos;
            r.pos = poss199Idx + 2;
            s199Idx = r.bytes[poss199Idx]! | (r.bytes[poss199Idx + 1]! << 8);
          } else {
            f199Idx = r.readOperand();
            s199Idx = r.readOperand();
          }
          const f199 = frame.environment[f199Idx]!;
          const s199 = frame.environment[s199Idx]!;
          const k199Idx = r.readOperand();
          const pos199 = r.pos;
          r.pos = pos199 + 1;
          const rel199 = (r.bytes[pos199]! << 24) >> 24;
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f199,
              s199,
              k199Idx,
              CMP_GE,
            )
          )
            r.pos = r.pos + rel199;
          break;
        }
        case 180: {
          let f1100Idx: number, s1100Idx: number;
          if (r.operandWidth === 2) {
            const posf1100Idx = r.pos;
            r.pos = posf1100Idx + 2;
            f1100Idx = r.bytes[posf1100Idx]! | (r.bytes[posf1100Idx + 1]! << 8);
            const poss1100Idx = r.pos;
            r.pos = poss1100Idx + 2;
            s1100Idx = r.bytes[poss1100Idx]! | (r.bytes[poss1100Idx + 1]! << 8);
          } else {
            f1100Idx = r.readOperand();
            s1100Idx = r.readOperand();
          }
          const f1100 = frame.environment[f1100Idx]!;
          const s1100 = frame.environment[s1100Idx]!;
          const k1100Idx = r.readOperand();
          const target1100 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1100,
              s1100,
              k1100Idx,
              CMP_GE,
            )
          )
            r.pos = target1100;
          break;
        }
        case 181: {
          // CMP_STRICT_EQUAL_LOCAL_PROP_SHORT：first === second[key] 为假时短跳转。
          let f1101Idx: number, s1101Idx: number;
          if (r.operandWidth === 2) {
            const posf1101Idx = r.pos;
            r.pos = posf1101Idx + 2;
            f1101Idx = r.bytes[posf1101Idx]! | (r.bytes[posf1101Idx + 1]! << 8);
            const poss1101Idx = r.pos;
            r.pos = poss1101Idx + 2;
            s1101Idx = r.bytes[poss1101Idx]! | (r.bytes[poss1101Idx + 1]! << 8);
          } else {
            f1101Idx = r.readOperand();
            s1101Idx = r.readOperand();
          }
          const f1101 = frame.environment[f1101Idx]!;
          const s1101 = frame.environment[s1101Idx]!;
          const k1101Idx = r.readOperand();
          const pos1101 = r.pos;
          r.pos = pos1101 + 1;
          const rel1101 = (r.bytes[pos1101]! << 24) >> 24;
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1101,
              s1101,
              k1101Idx,
              CMP_SE,
            )
          )
            r.pos = r.pos + rel1101;
          break;
        }
        case 182: {
          let f1120Idx: number, s1120Idx: number;
          if (r.operandWidth === 2) {
            const posf1120Idx = r.pos;
            r.pos = posf1120Idx + 2;
            f1120Idx = r.bytes[posf1120Idx]! | (r.bytes[posf1120Idx + 1]! << 8);
            const poss1120Idx = r.pos;
            r.pos = poss1120Idx + 2;
            s1120Idx = r.bytes[poss1120Idx]! | (r.bytes[poss1120Idx + 1]! << 8);
          } else {
            f1120Idx = r.readOperand();
            s1120Idx = r.readOperand();
          }
          const f1120 = frame.environment[f1120Idx]!;
          const s1120 = frame.environment[s1120Idx]!;
          const k1120Idx = r.readOperand();
          const target1120 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1120,
              s1120,
              k1120Idx,
              CMP_SE,
            )
          )
            r.pos = target1120;
          break;
        }
        case 183: {
          // CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT：first !== second[key] 为假时短跳转。
          let f1121Idx: number, s1121Idx: number;
          if (r.operandWidth === 2) {
            const posf1121Idx = r.pos;
            r.pos = posf1121Idx + 2;
            f1121Idx = r.bytes[posf1121Idx]! | (r.bytes[posf1121Idx + 1]! << 8);
            const poss1121Idx = r.pos;
            r.pos = poss1121Idx + 2;
            s1121Idx = r.bytes[poss1121Idx]! | (r.bytes[poss1121Idx + 1]! << 8);
          } else {
            f1121Idx = r.readOperand();
            s1121Idx = r.readOperand();
          }
          const f1121 = frame.environment[f1121Idx]!;
          const s1121 = frame.environment[s1121Idx]!;
          const k1121Idx = r.readOperand();
          const pos1121 = r.pos;
          r.pos = pos1121 + 1;
          const rel1121 = (r.bytes[pos1121]! << 24) >> 24;
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1121,
              s1121,
              k1121Idx,
              CMP_SNE,
            )
          )
            r.pos = r.pos + rel1121;
          break;
        }
        case 184: {
          let f1122Idx: number, s1122Idx: number;
          if (r.operandWidth === 2) {
            const posf1122Idx = r.pos;
            r.pos = posf1122Idx + 2;
            f1122Idx = r.bytes[posf1122Idx]! | (r.bytes[posf1122Idx + 1]! << 8);
            const poss1122Idx = r.pos;
            r.pos = poss1122Idx + 2;
            s1122Idx = r.bytes[poss1122Idx]! | (r.bytes[poss1122Idx + 1]! << 8);
          } else {
            f1122Idx = r.readOperand();
            s1122Idx = r.readOperand();
          }
          const f1122 = frame.environment[f1122Idx]!;
          const s1122 = frame.environment[s1122Idx]!;
          const k1122Idx = r.readOperand();
          const target1122 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1122,
              s1122,
              k1122Idx,
              CMP_SNE,
            )
          )
            r.pos = target1122;
          break;
        }
        case 185: {
          // CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT：first == second[key] 为假时短跳转。
          let f1111Idx: number, s1111Idx: number;
          if (r.operandWidth === 2) {
            const posf1111Idx = r.pos;
            r.pos = posf1111Idx + 2;
            f1111Idx = r.bytes[posf1111Idx]! | (r.bytes[posf1111Idx + 1]! << 8);
            const poss1111Idx = r.pos;
            r.pos = poss1111Idx + 2;
            s1111Idx = r.bytes[poss1111Idx]! | (r.bytes[poss1111Idx + 1]! << 8);
          } else {
            f1111Idx = r.readOperand();
            s1111Idx = r.readOperand();
          }
          const f1111 = frame.environment[f1111Idx]!;
          const s1111 = frame.environment[s1111Idx]!;
          const k1111Idx = r.readOperand();
          const pos1111 = r.pos;
          r.pos = pos1111 + 1;
          const rel1111 = (r.bytes[pos1111]! << 24) >> 24;
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1111,
              s1111,
              k1111Idx,
              CMP_EQ,
            )
          )
            r.pos = r.pos + rel1111;
          break;
        }
        case 186: {
          let f1112Idx: number, s1112Idx: number;
          if (r.operandWidth === 2) {
            const posf1112Idx = r.pos;
            r.pos = posf1112Idx + 2;
            f1112Idx = r.bytes[posf1112Idx]! | (r.bytes[posf1112Idx + 1]! << 8);
            const poss1112Idx = r.pos;
            r.pos = poss1112Idx + 2;
            s1112Idx = r.bytes[poss1112Idx]! | (r.bytes[poss1112Idx + 1]! << 8);
          } else {
            f1112Idx = r.readOperand();
            s1112Idx = r.readOperand();
          }
          const f1112 = frame.environment[f1112Idx]!;
          const s1112 = frame.environment[s1112Idx]!;
          const k1112Idx = r.readOperand();
          const target1112 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1112,
              s1112,
              k1112Idx,
              CMP_EQ,
            )
          )
            r.pos = target1112;
          break;
        }
        case 187: {
          // CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT：first != second[key] 为假时短跳转。
          let f1113Idx: number, s1113Idx: number;
          if (r.operandWidth === 2) {
            const posf1113Idx = r.pos;
            r.pos = posf1113Idx + 2;
            f1113Idx = r.bytes[posf1113Idx]! | (r.bytes[posf1113Idx + 1]! << 8);
            const poss1113Idx = r.pos;
            r.pos = poss1113Idx + 2;
            s1113Idx = r.bytes[poss1113Idx]! | (r.bytes[poss1113Idx + 1]! << 8);
          } else {
            f1113Idx = r.readOperand();
            s1113Idx = r.readOperand();
          }
          const f1113 = frame.environment[f1113Idx]!;
          const s1113 = frame.environment[s1113Idx]!;
          const k1113Idx = r.readOperand();
          const pos1113 = r.pos;
          r.pos = pos1113 + 1;
          const rel1113 = (r.bytes[pos1113]! << 24) >> 24;
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1113,
              s1113,
              k1113Idx,
              CMP_NE,
            )
          )
            r.pos = r.pos + rel1113;
          break;
        }
        case 188: {
          let f1123Idx: number, s1123Idx: number;
          if (r.operandWidth === 2) {
            const posf1123Idx = r.pos;
            r.pos = posf1123Idx + 2;
            f1123Idx = r.bytes[posf1123Idx]! | (r.bytes[posf1123Idx + 1]! << 8);
            const poss1123Idx = r.pos;
            r.pos = poss1123Idx + 2;
            s1123Idx = r.bytes[poss1123Idx]! | (r.bytes[poss1123Idx + 1]! << 8);
          } else {
            f1123Idx = r.readOperand();
            s1123Idx = r.readOperand();
          }
          const f1123 = frame.environment[f1123Idx]!;
          const s1123 = frame.environment[s1123Idx]!;
          const k1123Idx = r.readOperand();
          const target1123 =
            module.targetWidth === 2 ? r.readU16() : r.readU32();
          if (
            !compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              f1123,
              s1123,
              k1123Idx,
              CMP_NE,
            )
          )
            r.pos = target1123;
          break;
        }
        case 127: {
          // await：交付待等待的值，恢复后把结果压栈。
          const av = stPop(frame);
          vm.site = RESUME_VALUE;
          vm.suspValue = av;
          frame.acc = acc;
          return false;
        }
        case 128: {
          // yield：交付 {type:"yield"} 标记，恢复后把 sent 值压栈。
          const yv = stPop(frame);
          vm.site = RESUME_VALUE;
          vm.suspValue = { type: "yield", value: yv };
          frame.acc = acc;
          return false;
        }
        case 8: {
          let a8b: number, b8b: number;
          if (r.operandWidth === 2) {
            const pos8a = r.pos;
            r.pos = pos8a + 2;
            a8b = r.bytes[pos8a]! | (r.bytes[pos8a + 1]! << 8);
            const pos8b = r.pos;
            r.pos = pos8b + 2;
            b8b = r.bytes[pos8b]! | (r.bytes[pos8b + 1]! << 8);
          } else {
            a8b = r.readOperand();
            b8b = r.readOperand();
          }
          const ca8 = frame.environment[a8b]!;
          const cb8 = frame.environment[b8b]!;
          if (!ca8.initialized || !cb8.initialized) {
            throwTdzError();
          }
          const sp8 = frame.sp;
          frame.stack[sp8] = ca8.value;
          frame.stack[sp8 + 1] = cb8.value;
          frame.sp = sp8 + 2;
          break;
        }
        case 17: {
          const ni5 = r.readOperand();
          const gname5 = constants[ni5];
          if (typeof gname5 !== "string") {
            throwInvalidGlobalNameError();
          }
          const lex5 = lookupGlobalLex(vm.rt);
          if (lex5 !== undefined) {
            const cell5 = lex5.get(gname5);
            if (cell5 !== undefined) {
              if (!cell5.initialized) {
                throwTdzError();
              }
              frame.stack[frame.sp++] = cell5.value;
              break;
            }
          }
          const fid5 = vm.rt.nameToFunc[gname5];
          if (fid5 !== undefined) {
            // nameToFunc 只登记模块入口与模块顶层函数声明根：句柄按
            // (fid, undefined) 缓存，环境由被调函数自己的帧建立，不从调用帧借用。
            frame.stack[frame.sp++] = vm.rt.getGlobalFunction(fid5);
          } else {
            const globals5 = vm.rt.globals as Record<string, Value>;
            if (gname5 in globals5) {
              // 保持与规范一致的探测顺序：in → 自有属性判定 → Reflect.get。
              // 不能直接读 globalReceiver：自定义 globals 可能是 Proxy，跳过 get 陷阱
              // 会改变可观察语义。
              const receiver5 = Object.hasOwn(globals5, gname5)
                ? globals5
                : vm.rt.globalReceiver;
              frame.stack[frame.sp++] = Reflect.get(
                globals5,
                gname5,
                receiver5,
              );
            } else {
              const lx5 = readHostLexical(vm.rt, gname5);
              if (lx5 === LEXICAL_NOT_FOUND) {
                throw new ReferenceError(gname5 + " is not defined");
              }
              frame.stack[frame.sp++] = lx5 as Value;
            }
          }
          break;
        }
        case 301: {
          frame.stack[frame.sp++] = createBareArray<Value>();
          break;
        }
        case 302: {
          const sp302 = frame.sp;
          if (sp302 < 1) throwStackUnderflowError();
          const arr302 = frame.stack[sp302 - 1] as unknown[];
          Object.setPrototypeOf(arr302, Array.prototype);
          break;
        }
        case 314: {
          // SPREAD_TO_ARRAY：宿主原生展开，避免逐元素字节码分发与裸数组收尾。
          const iterable314 = stPop(frame);
          frame.stack[frame.sp++] = spreadToArray(iterable314);
          break;
        }
        case 315: {
          // SPREAD_APPEND：原生展开到临时数组后直接下标写入裸目标数组。
          const iterable315 = stPop(frame);
          const target315 = stPop(frame) as unknown[];
          const items315 = spreadToArray(iterable315);
          for (let i = 0; i < items315.length; i++) {
            target315[target315.length] = items315[i];
          }
          break;
        }
        case 469: {
          // DUP_GET_PROPERTY_CONST：栈 [obj] → [obj, obj[key]]（保留接收者）。
          const keyIdx469 = r.readOperand();
          const key469 = constants[keyIdx469] as PropertyKey;
          const sp469 = frame.sp;
          if (sp469 < 1) throwStackUnderflowError();
          const obj469 = frame.stack[sp469 - 1];
          frame.stack[sp469] =
            privateKeyFlags[keyIdx469] === 0 && obj469 != null
              ? (obj469 as Record<PropertyKey, Value>)[key469]
              : readIndexValue(frame, obj469, key469);
          frame.sp = sp469 + 1;
          break;
        }
        case 470: {
          // CALL_METHOD_CONST：零实参方法调用，栈 [receiver] → [result]。
          const keyIdx470 = r.readOperand();
          const key470 = constants[keyIdx470] as PropertyKey;
          const sp470 = frame.sp;
          if (sp470 < 1) throwStackUnderflowError();
          const receiver470 = frame.stack[sp470 - 1];
          frame.sp = sp470 - 1;
          const callee470 =
            privateKeyFlags[keyIdx470] === 0 && receiver470 != null
              ? (receiver470 as Record<PropertyKey, Value>)[key470]
              : readIndexValue(frame, receiver470, key470);
          if (isHandle(callee470)) {
            const fnMeta470 = module.functions[callee470.functionId];
            const flags470 = fnMeta470 !== undefined ? fnMeta470.flags : 0;
            if ((flags470 & 4) !== 0) {
              const sp470g = frame.sp;
              frame.stack[sp470g] = makeGeneratorObject(
                vm.rt,
                callee470.functionId,
                callee470.environment,
                receiver470,
                [],
                callee470.brand,
                callee470,
                callee470.home,
              );
              frame.sp = sp470g + 1;
            } else if ((flags470 & 1) !== 0) {
              const sp470a = frame.sp;
              frame.stack[sp470a] = vm.rt.spawn(
                callee470.functionId,
                [],
                bindThis(flags470, receiver470, vm.rt.globalReceiver),
                callee470.environment,
                callee470.home,
                undefined,
                callee470.brand,
                callee470,
              );
              frame.sp = sp470a + 1;
            } else {
              const t470 = bindThis(
                flags470,
                receiver470,
                vm.rt.globalReceiver,
              );
              frame.acc = acc;
              pushFrame(
                frames,
                module,
                callee470.functionId,
                t470,
                [],
                callee470.environment,
                callee470.home,
                undefined,
                undefined,
                undefined,
                callee470.brand,
                callee470,
              );
            }
          } else {
            assertNoDynamicCode(callee470);
            const sp470h = frame.sp;
            frame.stack[sp470h] = callHost(callee470, receiver470, []);
            frame.sp = sp470h + 1;
          }
          break;
        }
        case 76: {
          // CALL：调用句柄 / 宿主函数。原先走 OP_HANDLERS 表，而那张表的调用点
          // 是极端多态的（一百来个处理器共用一个 `handler(vm)` 调用点），V8 无
          // 法内联；跨帧时才同步 vm.frame / vm.reader，避免每次调用写回。
          // CALL 与 RETURN 递归场景里占指令数的一半以上，内联后 fib 快约 10%。
          // 无接收者调用沿用 CALL：argc 的 bit 7（0x80）置位表示栈上没有 thisArg，
          // thisArg 按 undefined 处理，省去一次 PUSH_UNDEFINED 分发；未置位时与旧
          // 编码完全一致。编码固定 bit 7（argc ≤ 127），预解码宽度变化不影响解码。
          const raw76 = r.readOperand();
          const isUndef76 = (raw76 & 0x80) !== 0;
          const argc76 = isUndef76 ? raw76 & 0x7f : raw76;
          const argv76 = stTakeTop(frame, argc76);
          const sp76c = frame.sp;
          const callee76 = frame.stack[sp76c - 1];
          const thisArg76 = isUndef76 ? undefined : frame.stack[sp76c - 2];
          frame.sp = isUndef76 ? sp76c - 1 : sp76c - 2;
          if (isHandle(callee76)) {
            // 同上：一次读出 metadata 与 flags，按位判定生成器 / 异步 / 严格。
            const fnMeta76 = module.functions[callee76.functionId];
            const flags76 = fnMeta76 !== undefined ? fnMeta76.flags : 0;
            if ((flags76 & 4) !== 0) {
              const sp76g = frame.sp;
              frame.stack[sp76g] = makeGeneratorObject(
                vm.rt,
                callee76.functionId,
                callee76.environment,
                thisArg76,
                argv76,
                callee76.brand,
                callee76,
                callee76.home,
              );
              frame.sp = sp76g + 1;
            } else if ((flags76 & 1) !== 0) {
              const sp76a = frame.sp;
              frame.stack[sp76a] = vm.rt.spawn(
                callee76.functionId,
                argv76,
                bindThis(flags76, thisArg76, vm.rt.globalReceiver),
                callee76.environment,
                callee76.home,
                undefined,
                callee76.brand,
                callee76,
              );
              frame.sp = sp76a + 1;
            } else {
              const t76 = bindThis(flags76, thisArg76, vm.rt.globalReceiver);
              // 调用前把当前帧累加器暂存，子帧返回后由循环顶部的帧变化分支恢复。
              frame.acc = acc;
              pushFrame(
                frames,
                module,
                callee76.functionId,
                t76,
                argv76,
                callee76.environment,
                callee76.home,
                undefined,
                undefined,
                undefined,
                callee76.brand,
                callee76,
              );
            }
          } else {
            assertNoDynamicCode(callee76);
            const sp76h = frame.sp;
            frame.stack[sp76h] = callHost(callee76, thisArg76, argv76);
            frame.sp = sp76h + 1;
          }
          break;
        }
        case 77: {
          // RETURN：弹出返回值、退帧、把结果压回调用方；没有调用方时结束 VM。
          let rv77;
          if (frame.derived) {
            const exp77 = frame.sp > 0 ? frame.stack[--frame.sp] : undefined;
            if (exp77 === undefined) {
              if (frame.constructResult === undefined) {
                throw new ReferenceError(
                  "Byteveil VM: must call super() before returning from a derived constructor",
                );
              }
              rv77 = frame.constructResult;
            } else if (
              exp77 === null ||
              (typeof exp77 !== "object" && typeof exp77 !== "function")
            ) {
              // 不在此处抛错（会被构造器体内的 try/catch 误捕获），交由构造边界处理。
              rv77 = makeDerivedReturn();
            } else {
              rv77 = exp77;
            }
          } else {
            const exp77 = frame.sp > 0 ? frame.stack[--frame.sp] : undefined;
            // 基构造器显式返回对象时用它覆盖新实例；返回原始值则仍用实例。
            rv77 =
              exp77 !== null &&
              (typeof exp77 === "object" || typeof exp77 === "function")
                ? exp77
                : frame.constructResult !== undefined
                  ? frame.constructResult
                  : exp77;
          }
          const finishedFrame = frame;
          frames.length--;
          const resuming =
            frames.length > 0 ? frames[frames.length - 1]! : undefined;
          if (resuming !== undefined) acc = resuming.acc ?? 0;
          // 二次 super()：父构造器已经执行完，现在回到（或退出）调用方再抛
          // ReferenceError —— BindThisValue 在构造之后才失败，且必须能被派生
          // 构造器体内的 try/catch 捕获。这里不把返回值压回调用方：抛错路径上
          // 调用方栈必须是干净的，异常处理只会压入错误对象本身。
          if (resuming !== undefined) throwPendingSuperErrorIfAny(resuming);
          throwPendingSuperErrorIfAny(finishedFrame);
          if (resuming !== undefined) stPush(resuming, rv77);
          // 派生构造器以非 undefined 原始值完成：在构造边界抛 TypeError。
          // 此处已退出构造器帧，故不会被构造器体内的 try/catch 捕获。
          if (finishedFrame.isConstruct === true && isDerivedReturn(rv77)) {
            throw new TypeError(
              "Byteveil VM: derived constructor may only return an object or undefined",
            );
          }
          if (resuming !== undefined) {
            // 超类构造器帧返回时把实例回写到派生构造器帧：这才是 BindThisValue。
            applySuperCallBind(finishedFrame, resuming, rv77);
          } else {
            vm.returnValue = rv77;
            return true;
          }
          break;
        }
        case 80: {
          // PAUSE：生成器 body 起点。创建生成器对象时驱动只执行参数初始化
          // （prologue），到这里挂起；首次 next() 由新驱动从下一条指令继续。
          vm.site = RESUME_NONE;
          vm.suspValue = undefined;
          frame.acc = acc;
          return false;
        }
        // ── 累加器单操作数指令 —— 已移除 ──
        // 以下 opcode 已从 ISA 中移除，编译器不再发射：
        // LOAD_CONST_TO_ACC(263) / LOAD_LOCAL_TO_ACC(264) / STORE_ACC_TO_LOCAL(265) /
        // ADD_TO_ACC_*(266-269) / MUL_TO_ACC_*(270-271) / DIV_TO_ACC_*(272-273) /
        // MOD_TO_ACC_*(274-275) / PUSH_ACC(276) / POP_TO_ACC(277) / RETURN_ACC(278)。
        // 改用 *LocalToAccAndStore / *ConstToAccAndStore 超级指令替代。
        // ── 超级指令（Super-instructions） ──
        // 将高频指令序列合并为单条指令，减少 switch 分发开销。
        case 279: {
          // LOAD_CONST_TO_ACC_AND_STORE：acc = constants[k]; local[slot] = acc。
          // 将多条基础指令合并为单条超级指令，减少 switch 分发开销。
          let slot279: number, constIdx279: number;
          if (r.operandWidth === 2) {
            const pos279a = r.pos;
            r.pos = pos279a + 2;
            slot279 = r.bytes[pos279a]! | (r.bytes[pos279a + 1]! << 8);
            const pos279b = r.pos;
            r.pos = pos279b + 2;
            constIdx279 = r.bytes[pos279b]! | (r.bytes[pos279b + 1]! << 8);
          } else {
            slot279 = r.readOperand();
            constIdx279 = r.readOperand();
          }
          acc = constants[constIdx279];
          const c279 = frame.environment[slot279]!;
          if (c279.constant === true) {
            throwConstAssignError();
          }
          if (c279.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (c279.tdz === true && !c279.initialized) {
            throwTdzError();
          }
          c279.value = acc;
          c279.initialized = true;
          break;
        }
        case 280: {
          // ADD_LOCAL_TO_ACC_AND_STORE：acc = local[a]; acc += local[b]; local[a] = acc。
          let slotA280: number, slotB280: number;
          if (r.operandWidth === 2) {
            const pos280a = r.pos;
            r.pos = pos280a + 2;
            slotA280 = r.bytes[pos280a]! | (r.bytes[pos280a + 1]! << 8);
            const pos280b = r.pos;
            r.pos = pos280b + 2;
            slotB280 = r.bytes[pos280b]! | (r.bytes[pos280b + 1]! << 8);
          } else {
            slotA280 = r.readOperand();
            slotB280 = r.readOperand();
          }
          const env280 = frame.environment;
          if (env280.constructor !== EnvironmentRecord) {
            const slots280 = env280 as unknown as Value[];
            acc = (slots280[slotA280] as any) + (slots280[slotB280] as any);
            slots280[slotA280] = acc;
            break;
          }
          const cellA280 = env280[slotA280]!;
          const cellB280 = env280[slotB280]!;
          if (!cellA280.initialized || !cellB280.initialized) {
            throwTdzError();
          }
          acc = (cellA280.value as any) + (cellB280.value as any);
          if (cellA280.constant === true) {
            throwConstAssignError();
          }
          if (cellA280.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cellA280.tdz === true && !cellA280.initialized) {
            throwTdzError();
          }
          cellA280.value = acc;
          cellA280.initialized = true;
          break;
        }
        case 281: {
          // SUB_LOCAL_TO_ACC_AND_STORE：acc = local[a]; acc -= local[b]; local[a] = acc。
          let slotA281: number, slotB281: number;
          if (r.operandWidth === 2) {
            const pos281a = r.pos;
            r.pos = pos281a + 2;
            slotA281 = r.bytes[pos281a]! | (r.bytes[pos281a + 1]! << 8);
            const pos281b = r.pos;
            r.pos = pos281b + 2;
            slotB281 = r.bytes[pos281b]! | (r.bytes[pos281b + 1]! << 8);
          } else {
            slotA281 = r.readOperand();
            slotB281 = r.readOperand();
          }
          const cellA281 = frame.environment[slotA281]!;
          const cellB281 = frame.environment[slotB281]!;
          if (!cellA281.initialized || !cellB281.initialized) {
            throwTdzError();
          }
          acc = (cellA281.value as number) - (cellB281.value as number);
          if (cellA281.constant === true) {
            throwConstAssignError();
          }
          if (cellA281.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cellA281.tdz === true && !cellA281.initialized) {
            throwTdzError();
          }
          cellA281.value = acc;
          cellA281.initialized = true;
          break;
        }
        case 282: {
          // MUL_LOCAL_TO_ACC_AND_STORE：acc = local[a]; acc *= local[b]; local[a] = acc。
          let slotA282: number, slotB282: number;
          if (r.operandWidth === 2) {
            const pos282a = r.pos;
            r.pos = pos282a + 2;
            slotA282 = r.bytes[pos282a]! | (r.bytes[pos282a + 1]! << 8);
            const pos282b = r.pos;
            r.pos = pos282b + 2;
            slotB282 = r.bytes[pos282b]! | (r.bytes[pos282b + 1]! << 8);
          } else {
            slotA282 = r.readOperand();
            slotB282 = r.readOperand();
          }
          const cellA282 = frame.environment[slotA282]!;
          const cellB282 = frame.environment[slotB282]!;
          if (!cellA282.initialized || !cellB282.initialized) {
            throwTdzError();
          }
          acc = (cellA282.value as number) * (cellB282.value as number);
          if (cellA282.constant === true) {
            throwConstAssignError();
          }
          if (cellA282.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cellA282.tdz === true && !cellA282.initialized) {
            throwTdzError();
          }
          cellA282.value = acc;
          cellA282.initialized = true;
          break;
        }
        case 283: {
          // DIV_LOCAL_TO_ACC_AND_STORE：acc = local[a]; acc /= local[b]; local[a] = acc。
          let slotA283: number, slotB283: number;
          if (r.operandWidth === 2) {
            const pos283a = r.pos;
            r.pos = pos283a + 2;
            slotA283 = r.bytes[pos283a]! | (r.bytes[pos283a + 1]! << 8);
            const pos283b = r.pos;
            r.pos = pos283b + 2;
            slotB283 = r.bytes[pos283b]! | (r.bytes[pos283b + 1]! << 8);
          } else {
            slotA283 = r.readOperand();
            slotB283 = r.readOperand();
          }
          const cellA283 = frame.environment[slotA283]!;
          const cellB283 = frame.environment[slotB283]!;
          if (!cellA283.initialized || !cellB283.initialized) {
            throwTdzError();
          }
          acc = (cellA283.value as number) / (cellB283.value as number);
          if (cellA283.constant === true) {
            throwConstAssignError();
          }
          if (cellA283.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cellA283.tdz === true && !cellA283.initialized) {
            throwTdzError();
          }
          cellA283.value = acc;
          cellA283.initialized = true;
          break;
        }
        case 284: {
          // MOD_LOCAL_TO_ACC_AND_STORE：acc = local[a]; acc %= local[b]; local[a] = acc。
          let slotA284: number, slotB284: number;
          if (r.operandWidth === 2) {
            const pos284a = r.pos;
            r.pos = pos284a + 2;
            slotA284 = r.bytes[pos284a]! | (r.bytes[pos284a + 1]! << 8);
            const pos284b = r.pos;
            r.pos = pos284b + 2;
            slotB284 = r.bytes[pos284b]! | (r.bytes[pos284b + 1]! << 8);
          } else {
            slotA284 = r.readOperand();
            slotB284 = r.readOperand();
          }
          const cellA284 = frame.environment[slotA284]!;
          const cellB284 = frame.environment[slotB284]!;
          if (!cellA284.initialized || !cellB284.initialized) {
            throwTdzError();
          }
          acc = (cellA284.value as number) % (cellB284.value as number);
          if (cellA284.constant === true) {
            throwConstAssignError();
          }
          if (cellA284.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cellA284.tdz === true && !cellA284.initialized) {
            throwTdzError();
          }
          cellA284.value = acc;
          cellA284.initialized = true;
          break;
        }
        case 285: {
          // ADD_CONST_TO_ACC_AND_STORE：acc = local[slot]; acc += constants[k]; local[slot] = acc。
          let slot285: number, constIdx285: number;
          if (r.operandWidth === 2) {
            const pos285a = r.pos;
            r.pos = pos285a + 2;
            slot285 = r.bytes[pos285a]! | (r.bytes[pos285a + 1]! << 8);
            const pos285b = r.pos;
            r.pos = pos285b + 2;
            constIdx285 = r.bytes[pos285b]! | (r.bytes[pos285b + 1]! << 8);
          } else {
            slot285 = r.readOperand();
            constIdx285 = r.readOperand();
          }
          const env285 = frame.environment;
          if (env285.constructor !== EnvironmentRecord) {
            const slots285 = env285 as unknown as Value[];
            acc = (slots285[slot285] as any) + constants[constIdx285];
            slots285[slot285] = acc;
            break;
          }
          const cell285 = env285[slot285]!;
          if (!cell285.initialized) {
            throwTdzError();
          }
          acc = (cell285.value as any) + constants[constIdx285];
          if (cell285.constant === true) {
            throwConstAssignError();
          }
          if (cell285.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cell285.tdz === true && !cell285.initialized) {
            throwTdzError();
          }
          cell285.value = acc;
          cell285.initialized = true;
          break;
        }
        case 286: {
          // SUB_CONST_TO_ACC_AND_STORE：acc = local[slot]; acc -= constants[k]; local[slot] = acc。
          let slot286: number, constIdx286: number;
          if (r.operandWidth === 2) {
            const pos286a = r.pos;
            r.pos = pos286a + 2;
            slot286 = r.bytes[pos286a]! | (r.bytes[pos286a + 1]! << 8);
            const pos286b = r.pos;
            r.pos = pos286b + 2;
            constIdx286 = r.bytes[pos286b]! | (r.bytes[pos286b + 1]! << 8);
          } else {
            slot286 = r.readOperand();
            constIdx286 = r.readOperand();
          }
          const cell286 = frame.environment[slot286]!;
          if (!cell286.initialized) {
            throwTdzError();
          }
          acc = (cell286.value as number) - (constants[constIdx286] as number);
          if (cell286.constant === true) {
            throwConstAssignError();
          }
          if (cell286.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cell286.tdz === true && !cell286.initialized) {
            throwTdzError();
          }
          cell286.value = acc;
          cell286.initialized = true;
          break;
        }
        case 287: {
          // MUL_CONST_TO_ACC_AND_STORE：acc = local[slot]; acc *= constants[k]; local[slot] = acc。
          let slot287: number, constIdx287: number;
          if (r.operandWidth === 2) {
            const pos287a = r.pos;
            r.pos = pos287a + 2;
            slot287 = r.bytes[pos287a]! | (r.bytes[pos287a + 1]! << 8);
            const pos287b = r.pos;
            r.pos = pos287b + 2;
            constIdx287 = r.bytes[pos287b]! | (r.bytes[pos287b + 1]! << 8);
          } else {
            slot287 = r.readOperand();
            constIdx287 = r.readOperand();
          }
          const env287 = frame.environment;
          if (env287.constructor !== EnvironmentRecord) {
            const slots287 = env287 as unknown as Value[];
            acc =
              (slots287[slot287] as number) *
              (constants[constIdx287] as number);
            slots287[slot287] = acc;
            break;
          }
          const cell287 = env287[slot287]!;
          if (!cell287.initialized) {
            throwTdzError();
          }
          acc = (cell287.value as number) * (constants[constIdx287] as number);
          if (cell287.constant === true) {
            throwConstAssignError();
          }
          if (cell287.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cell287.tdz === true && !cell287.initialized) {
            throwTdzError();
          }
          cell287.value = acc;
          cell287.initialized = true;
          break;
        }
        case 288: {
          // DIV_CONST_TO_ACC_AND_STORE：acc = local[slot]; acc /= constants[k]; local[slot] = acc。
          let slot288: number, constIdx288: number;
          if (r.operandWidth === 2) {
            const pos288a = r.pos;
            r.pos = pos288a + 2;
            slot288 = r.bytes[pos288a]! | (r.bytes[pos288a + 1]! << 8);
            const pos288b = r.pos;
            r.pos = pos288b + 2;
            constIdx288 = r.bytes[pos288b]! | (r.bytes[pos288b + 1]! << 8);
          } else {
            slot288 = r.readOperand();
            constIdx288 = r.readOperand();
          }
          const cell288 = frame.environment[slot288]!;
          if (!cell288.initialized) {
            throwTdzError();
          }
          acc = (cell288.value as number) / (constants[constIdx288] as number);
          if (cell288.constant === true) {
            throwConstAssignError();
          }
          if (cell288.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cell288.tdz === true && !cell288.initialized) {
            throwTdzError();
          }
          cell288.value = acc;
          cell288.initialized = true;
          break;
        }
        case 289: {
          // MOD_CONST_TO_ACC_AND_STORE：acc = local[slot]; acc %= constants[k]; local[slot] = acc。
          let slot289: number, constIdx289: number;
          if (r.operandWidth === 2) {
            const pos289a = r.pos;
            r.pos = pos289a + 2;
            slot289 = r.bytes[pos289a]! | (r.bytes[pos289a + 1]! << 8);
            const pos289b = r.pos;
            r.pos = pos289b + 2;
            constIdx289 = r.bytes[pos289b]! | (r.bytes[pos289b + 1]! << 8);
          } else {
            slot289 = r.readOperand();
            constIdx289 = r.readOperand();
          }
          const cell289 = frame.environment[slot289]!;
          if (!cell289.initialized) {
            throwTdzError();
          }
          acc = (cell289.value as number) % (constants[constIdx289] as number);
          if (cell289.constant === true) {
            throwConstAssignError();
          }
          if (cell289.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cell289.tdz === true && !cell289.initialized) {
            throwTdzError();
          }
          cell289.value = acc;
          cell289.initialized = true;
          break;
        }
        case 290: {
          // RETURN_CONST：直接返回常量池项，等价于 PUSH_CONST k; RETURN。
          let constIdx290: number;
          if (r.operandWidth === 2) {
            const pos290a = r.pos;
            r.pos = pos290a + 2;
            constIdx290 = r.bytes[pos290a]! | (r.bytes[pos290a + 1]! << 8);
          } else {
            constIdx290 = r.readOperand();
          }
          const rv290 = constants[constIdx290];
          const finishedFrame290 = frame;
          frames.length--;
          const resuming290 =
            frames.length > 0 ? frames[frames.length - 1]! : undefined;
          if (resuming290 !== undefined) acc = resuming290.acc ?? 0;
          if (resuming290 !== undefined) {
            stPush(resuming290, rv290);
            applySuperCallBind(finishedFrame290, resuming290, rv290);
          } else {
            vm.returnValue = rv290;
            return true;
          }
          break;
        }
        case 291: {
          // RETURN_LOCAL：直接返回局部槽位，等价于 LOAD_LOCAL slot; RETURN。
          let slot291: number;
          if (r.operandWidth === 2) {
            const pos291a = r.pos;
            r.pos = pos291a + 2;
            slot291 = r.bytes[pos291a]! | (r.bytes[pos291a + 1]! << 8);
          } else {
            slot291 = r.readOperand();
          }
          const env291 = frame.environment;
          let rv291: Value;
          if (env291.constructor === EnvironmentRecord) {
            const cell291 = env291[slot291]!;
            if (!cell291.initialized) {
              throwTdzError();
            }
            rv291 = cell291.value;
          } else {
            // 平坦帧：环境是裸值数组，编译期已证明该函数无 TDZ / 保护标志。
            rv291 = (env291 as unknown as Value[])[slot291]!;
          }
          const finishedFrame291 = frame;
          frames.length--;
          const resuming291 =
            frames.length > 0 ? frames[frames.length - 1]! : undefined;
          if (resuming291 !== undefined) acc = resuming291.acc ?? 0;
          if (resuming291 !== undefined) {
            stPush(resuming291, rv291);
            applySuperCallBind(finishedFrame291, resuming291, rv291);
          } else {
            vm.returnValue = rv291;
            return true;
          }
          break;
        }
        case 292: {
          // LOAD_LOCAL_ADD_CONST：push local[slot] + constants[k]。
          let slot292: number, constIdx292: number;
          if (r.operandWidth === 2) {
            const pos292a = r.pos;
            r.pos = pos292a + 2;
            slot292 = r.bytes[pos292a]! | (r.bytes[pos292a + 1]! << 8);
            const pos292b = r.pos;
            r.pos = pos292b + 2;
            constIdx292 = r.bytes[pos292b]! | (r.bytes[pos292b + 1]! << 8);
          } else {
            slot292 = r.readOperand();
            constIdx292 = r.readOperand();
          }
          const env292 = frame.environment;
          let cell292: any;
          if (env292.constructor === EnvironmentRecord) {
            cell292 = env292[slot292]!;
            if (!cell292.initialized) {
              throwTdzError();
            }
            cell292 = cell292.value;
          } else {
            cell292 = (env292 as unknown as Value[])[slot292];
          }
          stPushNum(frame, (cell292 as any) + constants[constIdx292]);
          break;
        }
        case 293: {
          // LOAD_LOCAL_SUB_CONST：push local[slot] - constants[k]。
          let slot293: number, constIdx293: number;
          if (r.operandWidth === 2) {
            const pos293a = r.pos;
            r.pos = pos293a + 2;
            slot293 = r.bytes[pos293a]! | (r.bytes[pos293a + 1]! << 8);
            const pos293b = r.pos;
            r.pos = pos293b + 2;
            constIdx293 = r.bytes[pos293b]! | (r.bytes[pos293b + 1]! << 8);
          } else {
            slot293 = r.readOperand();
            constIdx293 = r.readOperand();
          }
          const env293 = frame.environment;
          let cell293: any;
          if (env293.constructor === EnvironmentRecord) {
            cell293 = env293[slot293]!;
            if (!cell293.initialized) {
              throwTdzError();
            }
            cell293 = cell293.value;
          } else {
            cell293 = (env293 as unknown as Value[])[slot293];
          }
          stPushNum(
            frame,
            (cell293 as number) - (constants[constIdx293] as number),
          );
          break;
        }
        case 294: {
          // LOAD_LOCAL_MUL_CONST：push local[slot] * constants[k]。
          let slot294: number, constIdx294: number;
          if (r.operandWidth === 2) {
            const pos294a = r.pos;
            r.pos = pos294a + 2;
            slot294 = r.bytes[pos294a]! | (r.bytes[pos294a + 1]! << 8);
            const pos294b = r.pos;
            r.pos = pos294b + 2;
            constIdx294 = r.bytes[pos294b]! | (r.bytes[pos294b + 1]! << 8);
          } else {
            slot294 = r.readOperand();
            constIdx294 = r.readOperand();
          }
          const env294 = frame.environment;
          let cell294: any;
          if (env294.constructor === EnvironmentRecord) {
            cell294 = env294[slot294]!;
            if (!cell294.initialized) {
              throwTdzError();
            }
            cell294 = cell294.value;
          } else {
            cell294 = (env294 as unknown as Value[])[slot294];
          }
          stPushNum(
            frame,
            (cell294 as number) * (constants[constIdx294] as number),
          );
          break;
        }
        case 295: {
          // LOAD_LOCAL_DIV_CONST：push local[slot] / constants[k]。
          let slot295: number, constIdx295: number;
          if (r.operandWidth === 2) {
            const pos295a = r.pos;
            r.pos = pos295a + 2;
            slot295 = r.bytes[pos295a]! | (r.bytes[pos295a + 1]! << 8);
            const pos295b = r.pos;
            r.pos = pos295b + 2;
            constIdx295 = r.bytes[pos295b]! | (r.bytes[pos295b + 1]! << 8);
          } else {
            slot295 = r.readOperand();
            constIdx295 = r.readOperand();
          }
          const env295 = frame.environment;
          let cell295: any;
          if (env295.constructor === EnvironmentRecord) {
            cell295 = env295[slot295]!;
            if (!cell295.initialized) {
              throwTdzError();
            }
            cell295 = cell295.value;
          } else {
            cell295 = (env295 as unknown as Value[])[slot295];
          }
          stPushNum(
            frame,
            (cell295 as number) / (constants[constIdx295] as number),
          );
          break;
        }
        case 296: {
          // LOAD_LOCAL_MOD_CONST：push local[slot] % constants[k]。
          let slot296: number, constIdx296: number;
          if (r.operandWidth === 2) {
            const pos296a = r.pos;
            r.pos = pos296a + 2;
            slot296 = r.bytes[pos296a]! | (r.bytes[pos296a + 1]! << 8);
            const pos296b = r.pos;
            r.pos = pos296b + 2;
            constIdx296 = r.bytes[pos296b]! | (r.bytes[pos296b + 1]! << 8);
          } else {
            slot296 = r.readOperand();
            constIdx296 = r.readOperand();
          }
          const env296 = frame.environment;
          let cell296: any;
          if (env296.constructor === EnvironmentRecord) {
            cell296 = env296[slot296]!;
            if (!cell296.initialized) {
              throwTdzError();
            }
            cell296 = cell296.value;
          } else {
            cell296 = (env296 as unknown as Value[])[slot296];
          }
          stPushNum(
            frame,
            (cell296 as number) % (constants[constIdx296] as number),
          );
          break;
        }
        case 297: {
          // COPY_LOCAL_TO_ACC_AND_STORE：local[b] = local[a]。
          let slotA297: number, slotB297: number;
          if (r.operandWidth === 2) {
            const pos297a = r.pos;
            r.pos = pos297a + 2;
            slotA297 = r.bytes[pos297a]! | (r.bytes[pos297a + 1]! << 8);
            const pos297b = r.pos;
            r.pos = pos297b + 2;
            slotB297 = r.bytes[pos297b]! | (r.bytes[pos297b + 1]! << 8);
          } else {
            slotA297 = r.readOperand();
            slotB297 = r.readOperand();
          }
          const cellA297 = frame.environment[slotA297]!;
          const cellB297 = frame.environment[slotB297]!;
          if (!cellA297.initialized) {
            throwTdzError();
          }
          acc = cellA297.value;
          if (cellB297.constant === true) {
            throwConstAssignError();
          }
          if (cellB297.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (cellB297.tdz === true && !cellB297.initialized) {
            throwTdzError();
          }
          cellB297.value = acc;
          cellB297.initialized = true;
          break;
        }
        case 7: {
          // COPY_LOCAL：target = source（保持写保护 / TDZ 检查）。
          const src7 = r.readOperand();
          const dst7 = r.readOperand();
          const srcCell7 = frame.environment[src7]!;
          if (!srcCell7.initialized) {
            throwTdzError();
          }
          const dstCell7 = frame.environment[dst7]!;
          if (dstCell7.constant === true) {
            throwConstAssignError();
          }
          if (dstCell7.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
            break;
          }
          if (dstCell7.tdz === true && !dstCell7.initialized) {
            throwTdzError();
          }
          dstCell7.value = srcCell7.value;
          dstCell7.initialized = true;
          break;
        }
        case 9: {
          // LOAD_LOCAL_OPTIONAL：未初始化槽位按 undefined 返回。
          const slot9 = r.readOperand();
          const cell9 = frame.environment[slot9];
          frame.stack[frame.sp++] =
            cell9 !== undefined && cell9.initialized ? cell9.value : undefined;
          break;
        }
        case 12: {
          const slot12 = r.readOperand();
          const env12 = frame.environment;
          // 平坦帧无 Cell：编译期已证明不存在初始化之外的写入，无需置位。
          if (env12.constructor !== EnvironmentRecord) break;
          env12[slot12]!.constant = true;
          break;
        }
        case 14: {
          const slot14 = r.readOperand();
          const env14 = frame.environment;
          // 平坦帧无 Cell：编译期已证明所有读取都在初始化之后。
          if (env14.constructor !== EnvironmentRecord) break;
          const cell14 = env14[slot14]!;
          cell14.tdz = true;
          cell14.initialized = false;
          break;
        }
        case 15: {
          const slot15 = r.readOperand();
          const env15 = frame.environment;
          if (env15.constructor !== EnvironmentRecord) {
            (env15 as unknown as Value[])[slot15] = stPop(frame);
            break;
          }
          const cell15 = env15[slot15]!;
          cell15.value = stPop(frame);
          cell15.initialized = true;
          break;
        }
        case 29: {
          stPush(frame, toPropertyKey(stPop(frame)));
          break;
        }
        case 31: {
          // GET_PROPERTY_CONST：常量键属性读取。
          const key31 = constants[r.readOperand()] as PropertyKey;
          const obj31 = stPop(frame);
          stPush(frame, readIndexValue(frame, obj31, key31));
          break;
        }
        case 34: {
          // DEFINE_DATA_PROPERTY：[obj, key, value] → []。
          const value34 = stPop(frame);
          const key34 = stPop(frame);
          const obj34 = stPop(frame);
          Object.defineProperty(Object(obj34), key34 as PropertyKey, {
            value: value34,
            writable: true,
            enumerable: true,
            configurable: true,
          });
          break;
        }
        case 81: {
          stPush(frame, {});
          break;
        }
        case 82: {
          stPush(frame, new Array(r.readOperand()));
          break;
        }
        case 88: {
          const count88 = r.readOperand();
          stPush(frame, stTakeTopArray(frame, count88));
          break;
        }
        case 89: {
          const pairs89 = r.readOperand();
          const sp89 = frame.sp;
          const base89 = sp89 - pairs89 * 2;
          if (base89 < 0) throwStackUnderflowError();
          frame.sp = base89;
          const stack89 = frame.stack;
          switch (pairs89) {
            case 0:
              stPush(frame, {});
              break;
            case 1:
              stPush(frame, {
                [stack89[base89] as PropertyKey]: stack89[base89 + 1]!,
              });
              break;
            case 2:
              stPush(frame, {
                [stack89[base89] as PropertyKey]: stack89[base89 + 1]!,
                [stack89[base89 + 2] as PropertyKey]: stack89[base89 + 3]!,
              });
              break;
            case 3:
              stPush(frame, {
                [stack89[base89] as PropertyKey]: stack89[base89 + 1]!,
                [stack89[base89 + 2] as PropertyKey]: stack89[base89 + 3]!,
                [stack89[base89 + 4] as PropertyKey]: stack89[base89 + 5]!,
              });
              break;
            case 4:
              stPush(frame, {
                [stack89[base89] as PropertyKey]: stack89[base89 + 1]!,
                [stack89[base89 + 2] as PropertyKey]: stack89[base89 + 3]!,
                [stack89[base89 + 4] as PropertyKey]: stack89[base89 + 5]!,
                [stack89[base89 + 6] as PropertyKey]: stack89[base89 + 7]!,
              });
              break;
            default: {
              frame.sp = sp89;
              const items89 = stTakeTop(frame, pairs89 * 2);
              stPush(frame, makeObjectFromPairs(items89));
              break;
            }
          }
          break;
        }
        case 90: {
          const name90 = constants[r.readOperand()] as string;
          const fn90 = stPop(frame);
          applyFunctionName(fn90, name90);
          stPush(frame, fn90);
          break;
        }
        case 298: {
          const keySlot298 = r.readOperand();
          const prefix298 = r.readOperand();
          const keyCell298 = frame.environment[keySlot298]!;
          if (!keyCell298.initialized) {
            throwTdzError();
          }
          const fn298 = stPop(frame);
          applyFunctionName(
            fn298,
            functionNameFromKey(keyCell298.value, prefix298),
          );
          stPush(frame, fn298);
          break;
        }
        case 299: {
          const source299 = stPop(frame);
          const target299 = stPop(frame);
          copyDataPropertiesTo(target299, source299);
          break;
        }
        // ── 无保护变体（仅由 constFree + tdzFree 函数的编译期改写产生） ──
        // 与对应的受保护指令语义一致，只是省去 Cell 的 TDZ / const / 命名函数
        // 表达式检查。编译期已经证明这些函数的所有槽位都不会带保护标志，
        // 因此运行时不必再逐条读取帧标志或判断 Cell 属性。
        case 317: {
          let idx317: number;
          if (r.operandWidth === 2) {
            const pos317 = r.pos;
            r.pos = pos317 + 2;
            idx317 = r.bytes[pos317]! | (r.bytes[pos317 + 1]! << 8);
          } else {
            idx317 = r.readOperand();
          }
          frame.stack[frame.sp++] = (frame.environment as unknown as Value[])[
            idx317
          ]!;
          break;
        }
        case 318: {
          let idx318: number;
          if (r.operandWidth === 2) {
            const pos318 = r.pos;
            r.pos = pos318 + 2;
            idx318 = r.bytes[pos318]! | (r.bytes[pos318 + 1]! << 8);
          } else {
            idx318 = r.readOperand();
          }
          const sp318 = frame.sp;
          if (sp318 < 1) throwStackUnderflowError();
          (frame.environment as unknown as Value[])[idx318] =
            frame.stack[sp318 - 1]!;
          frame.sp = sp318 - 1;
          break;
        }
        case 319: {
          const src319 = r.readOperand();
          const dst319 = r.readOperand();
          const env319 = frame.environment as unknown as Value[];
          env319[dst319] = env319[src319]!;
          break;
        }
        case 320: {
          let a320: number, b320: number;
          if (r.operandWidth === 2) {
            const pos320a = r.pos;
            r.pos = pos320a + 2;
            a320 = r.bytes[pos320a]! | (r.bytes[pos320a + 1]! << 8);
            const pos320b = r.pos;
            r.pos = pos320b + 2;
            b320 = r.bytes[pos320b]! | (r.bytes[pos320b + 1]! << 8);
          } else {
            a320 = r.readOperand();
            b320 = r.readOperand();
          }
          const env320 = frame.environment as unknown as Value[];
          const sp320 = frame.sp;
          frame.stack[sp320] = env320[a320]!;
          frame.stack[sp320 + 1] = env320[b320]!;
          frame.sp = sp320 + 2;
          break;
        }
        case 321: {
          const slot321 = r.readOperand();
          const obj321 = (frame.environment as unknown as Value[])[slot321]!;
          const key321Idx = r.readOperand();
          const key321 = constants[key321Idx] as PropertyKey;
          if (privateKeyFlags[key321Idx] === 0 && obj321 != null) {
            frame.stack[frame.sp++] = (obj321 as Record<PropertyKey, Value>)[
              key321
            ];
          } else {
            frame.stack[frame.sp++] = readIndexValue(frame, obj321, key321);
          }
          break;
        }
        case 322: {
          const slot322 = r.readOperand();
          const key322 = constants[r.readOperand()] as PropertyKey;
          const obj322 = stPop(frame);
          (frame.environment as unknown as Value[])[slot322] = readIndexValue(
            frame,
            obj322,
            key322,
          );
          break;
        }
        case 323: {
          const target323 = r.readOperand();
          const source323 = r.readOperand();
          const key323 = constants[r.readOperand()] as PropertyKey;
          const env323 = frame.environment as unknown as Value[];
          env323[target323] = readIndexValue(frame, env323[source323]!, key323);
          break;
        }
        case 324: {
          let slot324: number, constIdx324: number;
          if (r.operandWidth === 2) {
            const pos324a = r.pos;
            r.pos = pos324a + 2;
            slot324 = r.bytes[pos324a]! | (r.bytes[pos324a + 1]! << 8);
            const pos324b = r.pos;
            r.pos = pos324b + 2;
            constIdx324 = r.bytes[pos324b]! | (r.bytes[pos324b + 1]! << 8);
          } else {
            slot324 = r.readOperand();
            constIdx324 = r.readOperand();
          }
          acc = constants[constIdx324];
          (frame.environment as unknown as Value[])[slot324] = acc;
          break;
        }
        case 325: {
          const target325 = r.readOperand();
          const source325 = r.readOperand();
          const env325 = frame.environment as unknown as Value[];
          env325[target325] = env325[source325]!;
          break;
        }
        case 326: {
          let first326Idx: number;
          if (r.operandWidth === 2) {
            const pos326a = r.pos;
            r.pos = pos326a + 2;
            first326Idx = r.bytes[pos326a]! | (r.bytes[pos326a + 1]! << 8);
          } else {
            first326Idx = r.readOperand();
          }
          const const326Idx = r.readOperand();
          const value326 = constants[const326Idx] as number;
          const pos326 = r.pos;
          r.pos = pos326 + 1;
          const rel326 = (r.bytes[pos326]! << 24) >> 24;
          if (
            !(
              ((frame.environment as unknown as Value[])[
                first326Idx
              ]! as number) < value326
            )
          ) {
            r.pos = r.pos + rel326;
          }
          break;
        }
        case 327: {
          let first327Idx: number;
          if (r.operandWidth === 2) {
            const pos327a = r.pos;
            r.pos = pos327a + 2;
            first327Idx = r.bytes[pos327a]! | (r.bytes[pos327a + 1]! << 8);
          } else {
            first327Idx = r.readOperand();
          }
          const const327Idx = r.readOperand();
          const value327 = constants[const327Idx] as number;
          const pos327 = r.pos;
          r.pos = pos327 + 1;
          const rel327 = (r.bytes[pos327]! << 24) >> 24;
          if (
            !(
              ((frame.environment as unknown as Value[])[
                first327Idx
              ]! as number) <= value327
            )
          ) {
            r.pos = r.pos + rel327;
          }
          break;
        }
        case 363:
          cmpLocalConstEquality(frame, r, module, "===", true, false);
          break;
        case 365:
          cmpLocalConstEquality(frame, r, module, "!==", true, false);
          break;
        case 367:
          cmpLocalConstEquality(frame, r, module, "==", true, false);
          break;
        case 369:
          cmpLocalConstEquality(frame, r, module, "!=", true, false);
          break;
        case 371:
          cmpLocalConstEquality(frame, r, module, "===", true, true);
          break;
        case 372:
          cmpLocalConstEquality(frame, r, module, "!==", true, true);
          break;
        case 373:
          cmpLocalConstEquality(frame, r, module, "==", true, true);
          break;
        case 374:
          cmpLocalConstEquality(frame, r, module, "!=", true, true);
          break;
        case 375:
        case 376: {
          // ACCUM_INDEX_LOOP_STEP(_SHORT)：循环步超级指令，
          // `[op][target][base][index][key][rel i8 / target]`。
          // 等价于依次执行 ADD_ACCUMULATE_LOCAL_INDEX（+）与
          // INC_CMP_LESS_THAN_LOCAL_PROP（<，first=index、second=base）：
          // 先用旧 index 取元素并累加，再对当时的 index 值自增，最后读 base[key]
          // 比较，为真跳回循环体。检查顺序与两条原指令逐项一致。
          let t375Idx: number, b375Idx: number, i375Idx: number;
          if (r.operandWidth === 2) {
            const pos375t = r.pos;
            r.pos = pos375t + 2;
            t375Idx = r.bytes[pos375t]! | (r.bytes[pos375t + 1]! << 8);
            const pos375b = r.pos;
            r.pos = pos375b + 2;
            b375Idx = r.bytes[pos375b]! | (r.bytes[pos375b + 1]! << 8);
            const pos375i = r.pos;
            r.pos = pos375i + 2;
            i375Idx = r.bytes[pos375i]! | (r.bytes[pos375i + 1]! << 8);
          } else {
            t375Idx = r.readOperand();
            b375Idx = r.readOperand();
            i375Idx = r.readOperand();
          }
          const k375Idx = r.readOperand();
          let jumpTo375: number;
          if (op === 375) {
            const pos375 = r.pos;
            r.pos = pos375 + 1;
            jumpTo375 = r.pos + ((r.bytes[pos375]! << 24) >> 24);
          } else {
            jumpTo375 = module.targetWidth === 2 ? r.readU16() : r.readU32();
          }
          const env375 = frame.environment;
          if (env375.constructor !== EnvironmentRecord) {
            const slots375 = env375 as unknown as Value[];
            slots375[t375Idx] =
              (slots375[t375Idx] as number) +
              (readIndexValue(
                frame,
                slots375[b375Idx],
                slots375[i375Idx],
              ) as number);
            const numeric375 = toNumeric(slots375[i375Idx]);
            slots375[i375Idx] =
              typeof numeric375 === "bigint"
                ? numeric375 + 1n
                : (numeric375 as number) + 1;
            const base375 = slots375[b375Idx];
            const key375 = constants[k375Idx] as PropertyKey;
            const prop375 =
              privateKeyFlags[k375Idx] === 0 && base375 != null
                ? (base375 as Record<PropertyKey, Value>)[key375]
                : readIndexValue(frame, base375, key375);
            if ((slots375[i375Idx] as number) < (prop375 as number)) {
              r.pos = jumpTo375;
            }
            break;
          }
          const t375 = env375[t375Idx]!;
          const b375 = env375[b375Idx]!;
          const iOld375 = env375[i375Idx]!;
          if (!t375.initialized || !b375.initialized || !iOld375.initialized) {
            throwTdzError();
          }
          const next375 =
            (t375.value as number) +
            (readIndexValue(frame, b375.value, iOld375.value) as number);
          if (t375.constant === true) {
            throwConstAssignError();
          }
          if (t375.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
            // 非严格 NFE 名称绑定：原累加指令静默跳过写回，但仍继续执行原来的
            // inc-cmp 指令，因此这里不能提前 break。
          } else {
            t375.value = next375;
          }
          // 与展开形态一致：自增指令在累加之后重新读取索引槽位对应的 Cell；
          // 前面已确认 initialized，故无需再检查 TDZ / 重复置位。
          const i375 = env375[i375Idx]!;
          if (!i375.initialized) {
            throwTdzError();
          }
          const numericCell375 = toNumeric(i375.value);
          if (i375.constant === true) {
            throwConstAssignError();
          }
          if (i375.fnNameBinding === true) {
            if (frame.strict) {
              throwConstAssignError();
            }
          } else {
            i375.value =
              typeof numericCell375 === "bigint"
                ? numericCell375 + 1n
                : numericCell375 + 1;
          }
          if (
            compareLocalProp(
              privateKeyFlags,
              module,
              frame,
              i375,
              env375[b375Idx]!,
              k375Idx,
              CMP_LT,
            )
          ) {
            r.pos = jumpTo375;
          }
          break;
        }
        case 397:
        case 398:
        case 399:
        case 400: {
          // ACCUM_LOCAL_LOOP_STEP / ACCUM_MUL_LOCAL_LOOP_STEP：
          // `[op][accTarget][first][index][bound][rel i8 / target]`。
          // 等价于先执行 ADD_LOCAL_TO_ACC_AND_STORE（+）或
          // ADD_ACCUMULATE_MUL_LOCAL（*），再执行 INC_CMP_LESS_THAN_LOCALS
          // （<，first=index、second=bound）。检查顺序与展开逐项一致：
          // 读槽 TDZ → 算术（可能触发用户 valueOf）→ accTarget 写保护检查 →
          // 重读 index 槽自增 → 读 index / bound 比较并决定是否回跳。
          const isMul397 = op === 399 || op === 400;
          let a397: number, f397: number, i397: number, b397: number;
          if (r.operandWidth === 2) {
            const pa = r.pos;
            r.pos = pa + 2;
            a397 = r.bytes[pa]! | (r.bytes[pa + 1]! << 8);
            const pf = r.pos;
            r.pos = pf + 2;
            f397 = r.bytes[pf]! | (r.bytes[pf + 1]! << 8);
            const pi = r.pos;
            r.pos = pi + 2;
            i397 = r.bytes[pi]! | (r.bytes[pi + 1]! << 8);
            const pb = r.pos;
            r.pos = pb + 2;
            b397 = r.bytes[pb]! | (r.bytes[pb + 1]! << 8);
          } else {
            a397 = r.readOperand();
            f397 = r.readOperand();
            i397 = r.readOperand();
            b397 = r.readOperand();
          }
          let jumpTo397: number;
          if (op === 397 || op === 399) {
            const pj = r.pos;
            r.pos = pj + 1;
            jumpTo397 = r.pos + ((r.bytes[pj]! << 24) >> 24);
          } else {
            jumpTo397 = module.targetWidth === 2 ? r.readU16() : r.readU32();
          }
          const env397 = frame.environment;
          if (env397.constructor !== EnvironmentRecord) {
            const slots397 = env397 as unknown as Value[];
            if (isMul397) {
              slots397[a397] =
                (slots397[a397] as any) +
                (slots397[f397] as any) * (slots397[i397] as any);
            } else {
              slots397[a397] =
                (slots397[a397] as any) + (slots397[f397] as any);
            }
            // 自增时重读索引槽：accTarget 可能与 index 重叠。
            const numeric397 = toNumeric(slots397[i397]);
            slots397[i397] =
              typeof numeric397 === "bigint"
                ? numeric397 + 1n
                : (numeric397 as number) + 1;
            if ((slots397[i397] as number) < (slots397[b397] as number)) {
              r.pos = jumpTo397;
            }
            break;
          }
          const accCell397 = env397[a397]!;
          const firstCell397 = env397[f397]!;
          const oldIndexCell397 = env397[i397]!;
          if (isMul397) {
            if (
              !accCell397.initialized ||
              !firstCell397.initialized ||
              !oldIndexCell397.initialized
            ) {
              throwTdzError();
            }
          } else if (!accCell397.initialized || !firstCell397.initialized) {
            throwTdzError();
          }
          const next397 = isMul397
            ? (accCell397.value as any) +
              (firstCell397.value as any) * (oldIndexCell397.value as any)
            : (accCell397.value as any) + (firstCell397.value as any);
          if (accCell397.constant === true) {
            throwConstAssignError();
          }
          if (accCell397.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
          } else {
            if (accCell397.tdz === true && !accCell397.initialized) {
              throwTdzError();
            }
            accCell397.value = next397;
            accCell397.initialized = true;
          }
          // 与 INC_CMP_LESS_THAN_LOCALS 一致：自增阶段重新读取索引槽的 Cell。
          const indexCell397 = env397[i397]!;
          if (!indexCell397.initialized) {
            throwTdzError();
          }
          const numericCell397 = toNumeric(indexCell397.value);
          if (indexCell397.constant === true) {
            throwConstAssignError();
          }
          if (indexCell397.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
          } else {
            indexCell397.value =
              typeof numericCell397 === "bigint"
                ? numericCell397 + 1n
                : numericCell397 + 1;
          }
          const leftCell397 = env397[i397]!;
          const boundCell397 = env397[b397]!;
          if (!leftCell397.initialized || !boundCell397.initialized) {
            throwTdzError();
          }
          if ((leftCell397.value as number) < (boundCell397.value as number)) {
            r.pos = jumpTo397;
          }
          break;
        }
        case 401:
        case 402: {
          // ACCUM_LOCAL_CONST_LOOP_STEP(_SHORT)：
          // `[op][accTarget][first][index][constIndex][rel i8 / target]`。
          // 等价于 ACCUM_LOCAL_TO_ACC_AND_STORE(+)、INCREMENT_LOCAL(+1) 与
          // CMP_LESS_THAN_LOCAL_CONST_SHORT 三块依次展开，检查顺序逐项一致。
          let a401: number, f401: number, i401: number, k401: number;
          if (r.operandWidth === 2) {
            const pa = r.pos;
            r.pos = pa + 2;
            a401 = r.bytes[pa]! | (r.bytes[pa + 1]! << 8);
            const pf = r.pos;
            r.pos = pf + 2;
            f401 = r.bytes[pf]! | (r.bytes[pf + 1]! << 8);
            const pi = r.pos;
            r.pos = pi + 2;
            i401 = r.bytes[pi]! | (r.bytes[pi + 1]! << 8);
            const pk = r.pos;
            r.pos = pk + 2;
            k401 = r.bytes[pk]! | (r.bytes[pk + 1]! << 8);
          } else {
            a401 = r.readOperand();
            f401 = r.readOperand();
            i401 = r.readOperand();
            k401 = r.readOperand();
          }
          let jumpTo401: number;
          if (op === 401) {
            const pj = r.pos;
            r.pos = pj + 1;
            jumpTo401 = r.pos + ((r.bytes[pj]! << 24) >> 24);
          } else {
            jumpTo401 = module.targetWidth === 2 ? r.readU16() : r.readU32();
          }
          const bound401 = constants[k401];
          const env401 = frame.environment;
          if (env401.constructor !== EnvironmentRecord) {
            const slots401 = env401 as unknown as Value[];
            slots401[a401] = (slots401[a401] as any) + (slots401[f401] as any);
            const numeric401 = toNumeric(slots401[i401]);
            slots401[i401] =
              typeof numeric401 === "bigint"
                ? numeric401 + 1n
                : (numeric401 as number) + 1;
            if ((slots401[i401] as number) < (bound401 as number)) {
              r.pos = jumpTo401;
            }
            break;
          }
          const accCell401 = env401[a401]!;
          const firstCell401 = env401[f401]!;
          if (!accCell401.initialized || !firstCell401.initialized) {
            throwTdzError();
          }
          const next401 =
            (accCell401.value as any) + (firstCell401.value as any);
          if (accCell401.constant === true) {
            throwConstAssignError();
          }
          if (accCell401.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
          } else {
            if (accCell401.tdz === true && !accCell401.initialized) {
              throwTdzError();
            }
            accCell401.value = next401;
            accCell401.initialized = true;
          }
          // 自增阶段重新读取索引槽的 Cell，与 INCREMENT_LOCAL 一致。
          const indexCell401 = env401[i401]!;
          if (!indexCell401.initialized) {
            throwTdzError();
          }
          const numericCell401 = toNumeric(indexCell401.value);
          if (indexCell401.constant === true) {
            throwConstAssignError();
          }
          if (indexCell401.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
          } else {
            indexCell401.value =
              typeof numericCell401 === "bigint"
                ? numericCell401 + 1n
                : numericCell401 + 1;
          }
          const leftCell401 = env401[i401]!;
          if (!leftCell401.initialized) {
            throwTdzError();
          }
          if ((leftCell401.value as number) < (bound401 as number)) {
            r.pos = jumpTo401;
          }
          break;
        }
        default: {
          // 核心与特性处理器已合并为单一密集表：一次索引读取即可分发；
          // frame / reader / frames 在跨帧时已同步到 vm 本体，无需逐条写回。
          if (op === 354) frame.acc = acc;
          const handler = vm.rt.opcodeHandlers[op];
          if (handler === undefined) {
            throw new Error("invalid opcode: " + op);
          }
          const result = handler(vm);
          if (result === "return") return true;
          if (result === "suspend") return false;
          break;
        }
      }
    } catch (err) {
      let handled = false;
      const isCompletion = err instanceof ReturnSignal;
      while (frames.length > 0) {
        const fr = frames[frames.length - 1]!;
        const entry = findHandler(
          module,
          fr.functionId,
          fr.reader.pos - 1,
          isCompletion,
        );
        if (entry) {
          // using 释放阶段的多个异常按规范逐个包裹当前 completion：
          // 最初 completion 是 body 抛出的 err（最内层 suppressed），
          // 逆序释放的异常依次成为外层 error，形成嵌套 SuppressedError 链。
          const pending = fr.disposeErrors;
          let completedErr = err;
          if (pending !== undefined && pending.length > 0) {
            fr.disposeErrors = undefined;
            completedErr =
              foldDisposeErrors(vm.rt.globals, err, pending) ?? err;
          }
          // 异常可能从表达式求值中途抛出，此时帧的操作数栈上还留着
          // 已求值的部分操作数（例如 `f(a, boom())` 的接收者与已算好的实参）。
          // 处理器入口只认栈顶的异常值，故先把栈清空再压入，否则残留值会被
          // 后续 RETURN 当成返回值读走（严格模式下 `h()` 曾因此返回 `1`）。
          fr.sp = 0;
          stPush(fr, completedErr);
          fr.reader.pos = entry.handler;
          handled = true;
          break;
        }
        frames.length--;
      }
      if (!handled) {
        throw err;
      }
      continue;
    }
  }
  return true;
}

/**
 * 生成器 / 异步函数的执行入口：把 step 的挂起交付给调用方，把恢复值送回 step。
 * 外部协议（.next / .throw / .return 与 yield 标记）完全由生成器对象包装层处理，
 * 这里只做「挂起 ⇄ 恢复」的搬运。
 */
export function* run(
  rt: Runtime,
  functionId: number,
  args: Value[],
  thisValue: Value,
  captured?: EnvironmentRecord | undefined,
  home?: object | undefined,
  newTarget?: Value,
  startOverride?: number | undefined,
  endOverride?: number | undefined,
  existingFrames?: VMFrame[] | undefined,
  brand?: Value,
  callee?: Value,
): Generator<unknown, unknown, unknown> {
  const vm = createExecState(
    rt,
    functionId,
    args,
    thisValue,
    captured,
    home,
    newTarget,
    startOverride,
    endOverride,
    existingFrames,
    brand,
    callee,
  );
  for (;;) {
    if (step(vm)) return vm.returnValue;
    let resumed: Value;
    try {
      resumed = yield vm.suspValue;
    } catch (err) {
      // await 被拒绝（stepTask 用 gen.throw 送入）与 yield 处的 throw 完成
      // 都从这里回到挂起点。
      vm.hasResume = true;
      vm.resumeIsThrow = true;
      vm.resumeValue = err;
      continue;
    }
    vm.hasResume = true;
    vm.resumeIsThrow = false;
    vm.resumeValue = resumed;
  }
}

/** 同步入口：一次 step 必须跑完，出现挂起即内部一致性错误。 */
export function runSync(
  rt: Runtime,
  functionId: number,
  args: Value[],
  thisValue: Value,
  captured?: EnvironmentRecord | undefined,
  home?: object | undefined,
  newTarget?: Value,
  startOverride?: number | undefined,
  endOverride?: number | undefined,
  existingFrames?: VMFrame[] | undefined,
  brand?: Value,
  callee?: Value,
): Value {
  const vm = createExecState(
    rt,
    functionId,
    args,
    thisValue,
    captured,
    home,
    newTarget,
    startOverride,
    endOverride,
    existingFrames,
    brand,
    callee,
  );
  if (!step(vm)) syncSuspend();
  return vm.returnValue;
}
