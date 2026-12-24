/**
 * 寄存器式解释器。
 *
 * 执行 `RegModule`：每帧拥有寄存器文件与词法环境，指令操作数直接寻址，
 * 不使用操作数栈。VM→VM 调用使用显式帧栈，宿主函数通过 Reflect.apply 调用。
 */

import { createBareArray } from "../runtime/bare-array.js";
import { makeArgumentsObject } from "../runtime/arguments.js";
import { FeedbackVector } from "./feedback.js";
import { BIN_KIND, ROP, type BinKind } from "./isa.js";
import type { RegConstant, RegFunctionEntry, RegModule } from "./module.js";

/** 宿主内建函数原型在模块加载时解析一次，供 VM 函数句柄保持与原生一致的反射形态。 */
const GENERATOR_FUNCTION_PROTO = Object.getPrototypeOf(
  function* () {},
) as object;

const GENERATOR_OBJECT_PROTO = (
  GENERATOR_FUNCTION_PROTO as { prototype: object }
).prototype;

const ASYNC_GENERATOR_FUNCTION_PROTO = Object.getPrototypeOf(
  async function* () {},
) as object;

const ASYNC_GENERATOR_OBJECT_PROTO = (
  ASYNC_GENERATOR_FUNCTION_PROTO as { prototype: object }
).prototype;

const ASYNC_FUNCTION_PROTO = Object.getPrototypeOf(
  async function () {},
) as object;

/** 动态代码守卫：宿主 eval / Function 的动态取得路径也必须拒绝执行。 */
const HOST_EVAL: unknown = typeof eval === "function" ? eval : null;

function assertNoDynamicCode(callee: unknown): void {
  if (HOST_EVAL !== null && callee === HOST_EVAL) {
    throw new EvalError("Byteveil VM: eval is not supported");
  }
  if (callee === Function) {
    throw new EvalError(
      "Byteveil VM: the Function constructor is not supported",
    );
  }
}

/**
 * 构造位置的动态代码守卫：只有 newTarget 是继承自 Function 的 VM 类时才放行
 * Function 构造器（满足子类构造语义）；直接 new Function(...)、宿主 newTarget
 * 与普通调用仍按动态代码入口拒绝。注意：继承 Function 的 VM 类本身仍可通过
 * new Fn("return ...") 生成动态函数，这是支持 Function 子类构造的必然语义。
 */
function assertNoDynamicCodeConstruct(
  callee: unknown,
  allowedFunctionSubclass: boolean,
): void {
  if (callee === Function && allowedFunctionSubclass) {
    return;
  }
  assertNoDynamicCode(callee);
}

const INIT = 1;

const TDZ = 2;

const CONST = 4;

const FN_NAME = 8;

interface Cell {
  value: unknown;
  state: number;
}

interface Env {
  readonly cells: Cell[];
  readonly parent?: Env;
}

interface RegHandle {
  readonly __byteveilReg: true;
  readonly functionId: number;
  readonly env?: Env;
}

interface SuperBox {
  initialized: boolean;
  frame?: Frame;
}

interface Frame {
  readonly functionId: number;
  readonly fn: RegFunctionEntry;
  readonly code: Uint8Array;
  pc: number;
  readonly regs: unknown[];
  env: Env;
  readonly argv: readonly unknown[];
  thisValue: unknown;
  pendingDest: number;
  brand: unknown;
  readonly homeObject: unknown;
  readonly derived: boolean;
  readonly strict: boolean;
  thisInitialized: boolean;
  readonly isConstruct: boolean;
  constructInstance: unknown;
  readonly newTargetProto: object | undefined;
  readonly newTarget: unknown;
  readonly derivedBrand: unknown;
  readonly callee: unknown;

  /** 词法 this 盒子：箭头函数捕获创建点方法的盒子，保证逃逸后仍读同一份 this。 */
  thisBox: { value: unknown; initialized?: boolean };

  /** 派生构造器的 [[thisBindingStatus]] 共享盒；箭头函数捕获同一盒子。 */
  superBox: SuperBox | undefined;

  /** super() 正在构造的父帧完成后，把结果绑定到这个派生构造器帧。 */
  superBindTarget: Frame | undefined;
  disposeErrors: unknown[] | undefined;
  madeClosure: boolean;

  /** 当前 finally 清理处理器正在处理的完成值，供迭代器关闭区分 return/throw。 */
  handlerCompletion: unknown;
}

/**
 * 读取一个 16 位操作数。
 *
 * 早期版本使用 u8 寄存器 / 槽位，遇到较大函数会直接溢出；统一改成 u16 后
 * 单函数寄存器、槽位、实参数量和私有名编号都不再受 255 限制。
 */
function readRegOperand(frame: Frame): number {
  const pc = frame.pc;
  frame.pc = pc + 2;
  const code = frame.code;
  return code[pc]! | (code[pc + 1]! << 8);
}

interface FrameOptions {
  brand?: unknown;
  homeObject?: unknown;
  derived?: boolean;
  thisInitialized?: boolean;
  isConstruct?: boolean;
  constructInstance?: unknown;
  newTargetProto?: object;
  newTarget?: unknown;
  derivedBrand?: unknown;
  callee?: unknown;
  superBox?: SuperBox;
  superBindTarget?: Frame;
  thisBox?: { value: unknown; initialized?: boolean };
}

/** 对象字面量访问器 / 方法中 `super` 的延迟 home 标记：调用时按接收者取原型。 */
const DYNAMIC_HOME = Symbol("byteveil.dynamicHome");

interface ExecState {
  frames: Frame[];
}

/** 解释器向内层驱动交付的挂起请求。 */
type Suspension =
  | { readonly kind: "prologue" }
  | {
      readonly kind: "yield";
      readonly value: unknown;

      /** yield* 原样透传内层迭代器结果对象（保留其 done 形态）。 */
      readonly delegateResult?: unknown;
      readonly delegateAwait?: boolean;
    }
  | { readonly kind: "await"; readonly value: unknown };

type RegDriving = Generator<Suspension, unknown, unknown>;

interface ClassMeta {
  readonly ctorId: number;
  readonly env: Env | undefined;
  readonly proto: object;
  readonly superCtor: unknown;
  readonly brand: object;
}

/**
 * 一次类求值的私有名词法作用域。
 *
 * 规范把私有名当作每次求值新建的记录；同一个源码类体求值两次得到的 #x
 * 互不相同。作用域链同时表达嵌套类的闭包关系：内层类可以访问词法外层类的
 * 私有名，但两次独立求值之间不能互认。
 */
interface RegClassScope {
  readonly parent?: RegClassScope;
  staticBrand?: object;
  hasPrivateMethods?: boolean;
}

/**
 * 生成器 `.return()` 的完成信号。
 *
 * 驱动层把它作为恢复值送入挂起点；解释器在 YIELD / AWAIT 处识别后将其抛出，
 * 沿异常表传播时跳过普通 catch、只进入 finally 清理处理器，最终交还驱动层转成
 * `{ value, done: true }`。用单独的类标记，避免用户抛出的普通对象被误判。
 */
class ReturnSignal {
  constructor(readonly value: unknown) {}
}

export interface ExecuteRegOptions {
  readonly globals?: object;
  readonly thisArg?: unknown;
  readonly importMeta?: object;
  readonly importFn?: (specifier: string, options?: unknown) => unknown;

  /** 可选的反馈向量；同一向量可跨多次调用累计，内联缓存也存在其中。 */
  readonly feedbackVector?: FeedbackVector;

  /** 是否记录二元运算类型反馈；默认记录，运行时可关闭以降低开销。 */
  readonly recordBinaryFeedback?: boolean;
}

/** 与宿主运行时一致：用真正的 await 模拟 PromiseResolve + PerformPromiseThen。 */
function awaitSettle(
  value: unknown,
  onFulfilled: (value: unknown) => void,
  onRejected: (error: unknown) => void,
): void {
  // 用真正的 await 模拟 PromiseResolve + PerformPromiseThen：避免 Symbol.species
  // 与 Promise.prototype.constructor 被额外观察，tick 数也与原生一致。
  void (async () => {
    let settled: unknown;
    try {
      settled = await value;
    } catch (error) {
      try {
        onRejected(error);
      } catch {
        // onRejected 自身抛错时与宿主 Promise 反应作业一致，静默忽略。
      }
      return;
    }
    try {
      onFulfilled(settled);
    } catch (error) {
      try {
        onRejected(error);
      } catch {
        // onRejected 自身抛错时与宿主 Promise 反应作业一致，静默忽略。
      }
    }
  })();
}

/** 每个 realm（globals 对象）共享的全局词法绑定表。 */
const GLOBAL_LEX_KEY = Symbol.for("byteveil.realm.globalLex");

const realmGlobalLexicals = new WeakMap<object, Map<string, Cell>>();

function globalLexicalsOf(globals: object): Map<string, Cell> {
  const existing = (globals as Record<symbol, unknown>)[GLOBAL_LEX_KEY];
  if (existing instanceof Map) return existing as Map<string, Cell>;
  const created = new Map<string, Cell>();
  try {
    Object.defineProperty(globals, GLOBAL_LEX_KEY, {
      value: created,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  } catch {
    // globals 不可扩展或被冻结时无法挂符号属性，改用 WeakMap 回退存储。
  }
  const again = (globals as Record<symbol, unknown>)[GLOBAL_LEX_KEY];
  if (again instanceof Map) return again as Map<string, Cell>;
  let fallback = realmGlobalLexicals.get(globals);
  if (!fallback) {
    fallback = created;
    realmGlobalLexicals.set(globals, fallback);
  }
  return fallback;
}

const LEXICAL_NOT_FOUND: unique symbol = Symbol("byteveil.lexicalNotFound");

let hostEvalDisabled = false;

const knownHostLexicals = new Set<string>();

let currentGlobals: Record<string, unknown> = globalThis as Record<
  string,
  unknown
>;

const hostLexicalWriters = new Map<string, (value: unknown) => unknown>();

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isEvalDisabledError(err: unknown): boolean {
  if (err instanceof EvalError) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "EvalError"
  );
}

function readHostLexical(name: string): unknown {
  if (hostEvalDisabled) return LEXICAL_NOT_FOUND;
  try {
    return (0, eval)(name);
  } catch (err) {
    if (err instanceof ReferenceError) return LEXICAL_NOT_FOUND;
    if (isEvalDisabledError(err)) {
      hostEvalDisabled = true;
      return LEXICAL_NOT_FOUND;
    }
    throw err;
  }
}

function isHostLexical(name: string): boolean {
  // 全局对象自有属性（var / 函数声明 / 宿主属性）不是词法绑定，
  // 不得经由宿主词法桥接，否则会绕过属性访问语义（如 getter / 删除）。
  if (Object.prototype.hasOwnProperty.call(currentGlobals, name)) return false;
  if (knownHostLexicals.has(name)) return true;
  if (readHostLexical(name) === LEXICAL_NOT_FOUND) return false;
  knownHostLexicals.add(name);
  return true;
}

function writeHostLexical(name: string, value: unknown): void {
  if (hostEvalDisabled) return;
  let writer = hostLexicalWriters.get(name);
  if (writer === undefined) {
    if (!IDENTIFIER_RE.test(name)) return;
    try {
      writer = new Function("value", `return ${name} = value;`) as (
        value: unknown,
      ) => unknown;
    } catch (err) {
      if (isEvalDisabledError(err)) hostEvalDisabled = true;
      return;
    }
    hostLexicalWriters.set(name, writer);
  }
  try {
    writer(value);
  } catch (err) {
    if (isEvalDisabledError(err)) {
      hostEvalDisabled = true;
      return;
    }
    throw err;
  }
}

/**
 * 同步迭代器 → AsyncFromSyncIterator 包装（for-await 回退路径）。
 *
 * 对齐 AsyncFromSyncIteratorPrototype：return 方法缺失时直接以参数完成；
 * throw 方法缺失时先关闭同步迭代器再拒绝 TypeError；所有结果值都经过
 * PromiseResolve + await（包含 done=true 的返回值）。
 */
function makeAsyncFromSyncIterator(syncIterator: unknown): object {
  if (
    syncIterator === null ||
    (typeof syncIterator !== "object" && typeof syncIterator !== "function")
  ) {
    throw new TypeError("Byteveil VM: iterator must be an object");
  }

  const wrap = (
    methodName: "next" | "return" | "throw",
    arg: unknown,
  ): Promise<unknown> => {
    let method: unknown;
    try {
      if (methodName === "throw") {
        const throwMethod = Reflect.get(Object(syncIterator), "throw");
        if (throwMethod === undefined || throwMethod === null) {
          const returnMethod = Reflect.get(Object(syncIterator), "return");
          if (returnMethod !== undefined && returnMethod !== null) {
            if (typeof returnMethod !== "function") {
              return Promise.reject(
                new TypeError("Byteveil VM: iterator return is not callable"),
              );
            }
            const closeResult = Reflect.apply(returnMethod, syncIterator, []);
            if (
              closeResult === null ||
              (typeof closeResult !== "object" &&
                typeof closeResult !== "function")
            ) {
              return Promise.reject(
                new TypeError(
                  "Byteveil VM: iterator return result is not an object",
                ),
              );
            }
          }
          return Promise.reject(
            new TypeError("Byteveil VM: iterator has no throw method"),
          );
        }
        method = throwMethod;
      } else {
        method = Reflect.get(Object(syncIterator), methodName);
        if (
          (method === undefined || method === null) &&
          methodName === "return"
        ) {
          return Promise.resolve({ value: arg, done: true });
        }
        if (method === undefined || method === null) {
          return Promise.reject(
            new TypeError(`Byteveil VM: iterator has no ${methodName} method`),
          );
        }
      }
      if (typeof method !== "function") {
        return Promise.reject(
          new TypeError(`Byteveil VM: iterator ${methodName} is not callable`),
        );
      }
      const result = Reflect.apply(method, syncIterator, [arg]);
      if (
        result === null ||
        (typeof result !== "object" && typeof result !== "function")
      ) {
        return Promise.reject(
          new TypeError("Byteveil VM: iterator result is not an object"),
        );
      }
      const done = Boolean(Reflect.get(result, "done"));
      const value = Reflect.get(result, "value");

      // 对齐 AsyncFromSyncIteratorContinuation：PromiseResolve(value) 后直接
      // PerformPromiseThen；用原生 await 避免 then 额外读取 constructor / species。
      return (async () => ({
        value: await value,
        done,
      }))();
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const wrapper: Record<PropertyKey, unknown> = {
    next: (arg?: unknown) => wrap("next", arg),
    return: (arg?: unknown) => wrap("return", arg),
    throw: (arg?: unknown) => wrap("throw", arg),
  };
  wrapper[Symbol.asyncIterator] = () => wrapper;
  return wrapper;
}

const regHandles = new WeakSet<object>();

function isRegHandle(value: unknown): value is RegHandle {
  if (typeof value !== "object" && typeof value !== "function") return false;
  if (value === null) return false;
  try {
    return regHandles.has(value as object);
  } catch {
    return false;
  }
}

/** IsConstructor：Proxy 的 [[Construct]] 存在性等价于目标是否可构造，且不读 prototype。 */
function isConstructor(value: unknown): boolean {
  if (typeof value !== "function") return false;
  if (isRegHandle(value)) return false;
  try {
    const desc = Object.getOwnPropertyDescriptor(value, "prototype");
    if (
      desc !== undefined &&
      Object.prototype.hasOwnProperty.call(desc, "value")
    ) {
      // 自有 data 属性 prototype：可构造（生成器 / async 除外）。
      let ctorName;
      try {
        ctorName = value.constructor?.name;
      } catch {
        ctorName = undefined;
      }
      if (
        ctorName === "GeneratorFunction" ||
        ctorName === "AsyncFunction" ||
        ctorName === "AsyncGeneratorFunction"
      ) {
        return false;
      }
      return true;
    }
  } catch {
    // 代理对象的属性访问可能抛错；回退到实际构造探测。
  }
  try {
    new (value as new (...a: unknown[]) => unknown)();
    return true;
  } catch {
    return false;
  }
}

function toNumeric(value: unknown): number | bigint {
  if (typeof value === "bigint") return value;
  return Number(value);
}

function toPropertyKey(value: unknown): PropertyKey {
  if (typeof value === "symbol") return value;
  if (typeof value !== "object" || value === null) return String(value);

  // 对象按 ToPrimitive(hint = string) 取原始值；尊重 @@toPrimitive 与 valueOf 回退。
  const exotic = Reflect.get(value, Symbol.toPrimitive);
  if (exotic !== undefined && exotic !== null) {
    if (typeof exotic !== "function") {
      throw new TypeError("Byteveil VM: @@toPrimitive is not callable");
    }
    const prim = Reflect.apply(exotic, value, ["string"]);
    if (
      prim !== null &&
      (typeof prim === "object" || typeof prim === "function")
    ) {
      throw new TypeError(
        "Byteveil VM: @@toPrimitive must return a primitive value",
      );
    }
    return typeof prim === "symbol" ? prim : String(prim);
  }
  const methodNames = ["toString", "valueOf"] as const;
  for (const name of methodNames) {
    const method = Reflect.get(value, name);
    if (typeof method !== "function") continue;
    const prim = Reflect.apply(method, value, []);
    if (
      prim === null ||
      (typeof prim !== "object" && typeof prim !== "function")
    ) {
      return typeof prim === "symbol" ? prim : String(prim);
    }
  }
  throw new TypeError("Byteveil VM: cannot convert object to property key");
}

function applyBinary(kind: BinKind, a: unknown, b: unknown): unknown {
  switch (kind) {
    case BIN_KIND.ADD:
      return (a as number) + (b as number);

    case BIN_KIND.SUB:
      return (a as number) - (b as number);

    case BIN_KIND.MUL:
      return (a as number) * (b as number);

    case BIN_KIND.DIV:
      return (a as number) / (b as number);

    case BIN_KIND.MOD:
      return (a as number) % (b as number);

    case BIN_KIND.EXP:
      return (a as number) ** (b as number);

    case BIN_KIND.BIT_AND:
      return (a as number) & (b as number);

    case BIN_KIND.BIT_OR:
      return (a as number) | (b as number);

    case BIN_KIND.BIT_XOR:
      return (a as number) ^ (b as number);

    case BIN_KIND.SHL:
      return (a as number) << (b as number);

    case BIN_KIND.SHR:
      return (a as number) >> (b as number);

    case BIN_KIND.USHR:
      return (a as number) >>> (b as number);

    case BIN_KIND.SEQ:
      return a === b;

    case BIN_KIND.SNEQ:
      return a !== b;

    case BIN_KIND.EQ:
      // eslint-disable-next-line eqeqeq
      return a == b;

    case BIN_KIND.NEQ:
      // eslint-disable-next-line eqeqeq
      return a != b;

    case BIN_KIND.LT:
      return (a as number) < (b as number);

    case BIN_KIND.GT:
      return (a as number) > (b as number);

    case BIN_KIND.LE:
      return (a as number) <= (b as number);

    case BIN_KIND.GE:
      return (a as number) >= (b as number);

    case BIN_KIND.IN:
      return (a as PropertyKey) in (b as object);

    case BIN_KIND.INSTANCEOF:
      return a instanceof (b as new (...args: never[]) => unknown);

    default:
      throw new Error(`Byteveil VM: unknown binary kind ${String(kind)}`);
  }
}

/**
 * 数字-数字快速路径。
 *
 * 只有在 typeof 左右操作数都是 number 且运算符不是 IN / INSTANCEOF 时调用；
 * 数值运算没有 ToPrimitive 副作用，直接计算与通用路径逐位一致。
 */
function isPrimitiveStringConcat(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" && typeof b !== "string") return false;
  const aPrim =
    a === null ||
    (typeof a !== "object" && typeof a !== "function" && typeof a !== "symbol");
  const bPrim =
    b === null ||
    (typeof b !== "object" && typeof b !== "function" && typeof b !== "symbol");
  return aPrim && bPrim;
}

function applyNumericBinary(kind: BinKind, a: number, b: number): unknown {
  switch (kind) {
    case BIN_KIND.ADD:
      return a + b;

    case BIN_KIND.SUB:
      return a - b;

    case BIN_KIND.MUL:
      return a * b;

    case BIN_KIND.DIV:
      return a / b;

    case BIN_KIND.MOD:
      return a % b;

    case BIN_KIND.EXP:
      return a ** b;

    case BIN_KIND.BIT_AND:
      return a & b;

    case BIN_KIND.BIT_OR:
      return a | b;

    case BIN_KIND.BIT_XOR:
      return a ^ b;

    case BIN_KIND.SHL:
      return a << b;

    case BIN_KIND.SHR:
      return a >> b;

    case BIN_KIND.USHR:
      return a >>> b;

    case BIN_KIND.SEQ:
      return a === b;

    case BIN_KIND.SNEQ:
      return a !== b;

    case BIN_KIND.EQ:
      // eslint-disable-next-line eqeqeq
      return a == b;

    case BIN_KIND.NEQ:
      // eslint-disable-next-line eqeqeq
      return a != b;

    case BIN_KIND.LT:
      return a < b;

    case BIN_KIND.GT:
      return a > b;

    case BIN_KIND.LE:
      return a <= b;

    case BIN_KIND.GE:
      return a >= b;

    default:
      throw new Error(
        `Byteveil VM: unknown numeric binary kind ${String(kind)}`,
      );
  }
}

function readProp(
  base: unknown,
  key: unknown,
  brandFallback?: (
    base: object,
    propKey: string,
  ) => { found: true; value: unknown } | undefined,
): unknown {
  if (base === null || base === undefined) {
    throw new TypeError(`cannot read property of ${String(base)}`);
  }
  const propKey = toPropertyKey(key);

  // 私有 mangled 成员（__bvP*）：直接按描述符读取，避免 Proxy 的 get 陷阱被触发
  // （规范中私有访问不经过 [[Get]]）。
  if (typeof propKey === "string" && propKey.startsWith("__bvP")) {
    let cur: unknown = base;
    while (cur !== null && cur !== undefined) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(cur, propKey);
      } catch {
        desc = undefined;
      }
      if (desc !== undefined) {
        if (typeof desc.get === "function") return desc.get.call(base);
        if (Object.prototype.hasOwnProperty.call(desc, "value"))
          return desc.value;
      }
      try {
        cur = Object.getPrototypeOf(cur);
      } catch {
        break;
      }
    }

    // 私有 mangled 成员可能挂在声明类原型上，而 return-override 实例是普通对象，
    // 其原型链不含该类原型；回退到接收者品牌（类原型/类句柄）上查找。
    const viaBrand = brandFallback?.(base as object, propKey);
    if (viaBrand !== undefined) return viaBrand.value;

    // 私有 mangled 成员在接收者品牌上不存在：按 PrivateBrandCheck 抛 TypeError。
    throw new TypeError(
      "Byteveil VM: cannot read private member from an object which did not contain it",
    );
  }
  return (base as Record<PropertyKey, unknown>)[propKey];
}

/**
 * 数组 / 字符串内建迭代器快速路径。
 *
 * 只在原型上的内建迭代方法未被改写时启用，返回行为与原生迭代器一致的对象：
 * 每次 next 读取实时 length 与元素（数组空洞得到 undefined，字符串按码点推进）。
 * 任何用户自定义迭代器都走通用协议路径，保证副作用与原型修改语义不变。
 */
const nativeArrayIterator = Array.prototype[Symbol.iterator];

const nativeStringIterator = String.prototype[Symbol.iterator];

function tryFastIterator(iterable: unknown): unknown | undefined {
  if (typeof iterable === "string") {
    if (String.prototype[Symbol.iterator] !== nativeStringIterator) {
      return undefined;
    }
    const str = iterable;
    let index = 0;
    const iterator: Record<PropertyKey, unknown> = {
      next(): { value: string | undefined; done: boolean } {
        if (index >= str.length) return { value: undefined, done: true };
        const code = str.codePointAt(index)!;
        index += code > 0xffff ? 2 : 1;
        return { value: String.fromCodePoint(code), done: false };
      },
    };
    iterator[Symbol.iterator] = () => iterator;
    return iterator;
  }
  if (Array.isArray(iterable)) {
    if (
      Array.prototype[Symbol.iterator] !== nativeArrayIterator ||
      Reflect.get(iterable, Symbol.iterator) !== nativeArrayIterator
    ) {
      return undefined;
    }
    const array = iterable as unknown[];
    let index = 0;
    const iterator: Record<PropertyKey, unknown> = {
      next(): { value: unknown; done: boolean } {
        if (index >= array.length) return { value: undefined, done: true };
        const value = array[index++];
        return { value, done: false };
      },
    };
    iterator[Symbol.iterator] = () => iterator;
    return iterator;
  }
  return undefined;
}

function openIterator(iterable: unknown): unknown {
  const fast = tryFastIterator(iterable);
  if (fast !== undefined) return fast;
  const method = Reflect.get(Object(iterable), Symbol.iterator);
  if (method === undefined || method === null) {
    throw new TypeError("Byteveil VM: value is not iterable");
  }
  if (typeof method !== "function") {
    throw new TypeError("Byteveil VM: iterator method is not callable");
  }
  const iterator = Reflect.apply(method, iterable, []);
  if (
    iterator === null ||
    (typeof iterator !== "object" && typeof iterator !== "function")
  ) {
    throw new TypeError("Byteveil VM: iterator must be an object");
  }
  return iterator;
}

function closeIterator(iterator: unknown, swallowErrors: boolean): void {
  if (iterator === undefined || iterator === null) return;
  try {
    const method = Reflect.get(Object(iterator), "return");
    if (method === undefined || method === null) return;
    if (typeof method !== "function") {
      throw new TypeError(
        "Byteveil VM: iterator return method is not callable",
      );
    }
    const result = Reflect.apply(method, iterator, []);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      throw new TypeError(
        "Byteveil VM: iterator return method did not return an object",
      );
    }
  } catch (err) {
    if (!swallowErrors) throw err;
  }
}

/** 模板对象按模块站点缓存：同一模块重复执行共享同一个冻结模板对象。 */
const moduleTemplateCaches = new WeakMap<RegModule, Map<number, unknown>>();

/** 默认反馈向量按模块复用，使重复执行同一模块时内联缓存可以跨调用命中。 */
const moduleFeedbacks = new WeakMap<RegModule, FeedbackVector>();

export function getModuleFeedbackVector(module: RegModule): FeedbackVector {
  let feedback = moduleFeedbacks.get(module);
  if (!feedback) {
    feedback = new FeedbackVector();
    moduleFeedbacks.set(module, feedback);
  }
  return feedback;
}

/** 重置模块默认反馈向量；模块尚未执行时返回 false。 */
export function resetModuleFeedbackVector(module: RegModule): boolean {
  const feedback = moduleFeedbacks.get(module);
  if (!feedback) return false;
  feedback.reset();
  return true;
}

/** 执行寄存器模块中的某个函数。 */
const regTopHandles = new WeakMap<object, Map<number, unknown>>();

const regEngines = new Map<
  RegModule,
  {
    functionId: number;
    globals: object;
    feedback: FeedbackVector;
    importMeta: unknown;
    importFn: unknown;
    recordBinaryFeedback: boolean;
    run: (args: readonly unknown[], thisArg: unknown) => unknown;
  }[]
>();

export function createRegEngine(
  module: RegModule,
  functionId = 0,
  options: ExecuteRegOptions = {},
): (args: readonly unknown[], thisArg: unknown) => unknown {
  const globals = (options.globals ?? globalThis) as Record<string, unknown>;
  currentGlobals = globals;
  let globalReceiver: object = globals;
  let globalProto: object | null = Object.getPrototypeOf(globals);
  while (globalProto !== null) {
    if (globalProto === globalThis) {
      globalReceiver = globalThis;
      break;
    }
    globalProto = Object.getPrototypeOf(globalProto);
  }
  const feedback = options.feedbackVector ?? getModuleFeedbackVector(module);
  const recordBinaryFeedback = options.recordBinaryFeedback !== false;

  /**
   * 执行一次二元运算：数字操作数走专用快速路径，其余回退通用语义。
   */
  const evaluateBinary = (
    functionId: number,
    pc: number,
    kind: BinKind,
    a: unknown,
    b: unknown,
  ): unknown => {
    if (kind <= BIN_KIND.GE && typeof a === "number" && typeof b === "number") {
      const result = applyNumericBinary(kind, a, b);
      if (recordBinaryFeedback) {
        feedback.recordBinarySite(functionId, pc, kind, a, b, result, true);
      }
      return result;
    }
    const result = applyBinary(kind, a, b);
    if (recordBinaryFeedback) {
      feedback.recordBinarySite(functionId, pc, kind, a, b, result, false);
    }
    return result;
  };
  let handleEpoch = 0;
  const importMeta = options.importMeta ?? {};
  const importFn =
    options.importFn ??
    (() => {
      throw new Error("Byteveil VM: dynamic import is not configured");
    });
  const globalLex = globalLexicalsOf(globals);
  const fnByName = new Map<string, number>();

  // Annex B 全局回退仅适用于非严格脚本：严格模式下块级函数声明不提升到全局，
  // 因此不能把模块内所有普通函数声明都作为未声明全局名的回退。
  const rootStrict = (module.functions[functionId]?.flags ?? 0) & 2;
  if (!rootStrict) {
    module.functions.forEach((fn, index) => {
      // Annex B 仅提升普通函数声明；生成器 / async / 箭头函数声明不进入全局回退表。
      if (fn.name === undefined) return;
      if (fn.flags & 13) return; // async(1) / generator(4) / arrow(8)
      fnByName.set(fn.name, index);
    });
  }
  const handles = new Map<number, RegHandle>();
  // 池按寄存器 / Cell 数量直接索引：数量是小的非负整数，数组下标比 Map 哈希
  // 更贴近每次调用 / 返回都要经过的帧分配热路径。
  const regPools = createBareArray<unknown[][]>();
  const cellPools = createBareArray<Cell[][]>();
  const externalHandles = new WeakMap<object, RegHandle>();

  // 外部传入的 args 在运行时固化为副本（见返回的 run 函数）。
  let templateCache = moduleTemplateCaches.get(module);
  if (!templateCache) {
    templateCache = new Map<number, unknown>();
    moduleTemplateCaches.set(module, templateCache);
  }
  const classMeta = new WeakMap<object, ClassMeta>();

  /** 已逃逸（被闭包捕获）的词法环境集合：其 Cell 数组不得回收复用。 */
  const escapedEnvs = new WeakSet<object>();

  /** 判断 newTarget 是否为继承自 Function 的 VM 类，供 Function 构造守卫收紧使用。 */
  const isFunctionSubclassNewTarget = (newTarget: unknown): boolean => {
    if (typeof newTarget !== "function" || newTarget === Function) {
      return false;
    }
    const seen = new Set<unknown>();
    let current: unknown = newTarget;
    while (typeof current === "function" && classMeta.has(current)) {
      if (seen.has(current)) return false;
      seen.add(current);
      const superCtor = classMeta.get(current)!.superCtor;
      if (superCtor === Function) return true;
      current = superCtor;
    }
    return false;
  };
  const handleBrands = new WeakMap<object, unknown>();
  const handleHomes = new WeakMap<object, unknown>();

  /** 箭头函数捕获的派生构造器 this/super 状态盒子。 */
  const handleSuperBoxes = new WeakMap<object, SuperBox>();

  /** 箭头函数捕获的词法 this 盒子。 */
  const handleThisBoxes = new WeakMap<object, { value: unknown }>();

  /** 箭头函数 / 方法 / 生成器 / async 句柄没有 [[Construct]]。 */
  const nonConstructableHandles = new WeakSet<object>();

  /** 品牌对象（原型 / 类句柄）→ 所属类求值作用域。 */
  const classScopes = new WeakMap<object, RegClassScope>();
  const privateMethodInstalls = new WeakMap<RegClassScope, WeakSet<object>>();

  /** 未能关联到品牌时的兼容作用域，避免宿主反射路径造出的类抛错。 */
  const fallbackClassScope: RegClassScope = {};

  /** 每次类求值、每个私有名、每个接收者各有独立槽位。 */
  const privateFieldsByScope = new WeakMap<
    RegClassScope,
    Map<number, WeakMap<object, { value: unknown }>>
  >();

  /** 静态私有字段也按类求值隔离，存放在所属作用域内。 */
  const privateStaticByScope = new WeakMap<
    RegClassScope,
    Map<number, unknown>
  >();
  const objectBrands = new WeakMap<object, Set<unknown>>();

  /** VM 自己创建、确定不是 Proxy 的对象，可安全参与属性内联缓存。 */
  const vmObjects = new WeakSet<object>();
  let topHandles = regTopHandles.get(module as object);
  if (topHandles === undefined) {
    topHandles = new Map<number, unknown>();
    regTopHandles.set(module as object, topHandles);
  }
  let rootHandle = topHandles.get(functionId) as RegHandle | undefined;
  if (rootHandle === undefined) {
    rootHandle = createHandle(functionId);
    topHandles.set(functionId, rootHandle);
  }

  const isSuperThisReady = (frame: Frame): boolean => {
    const owner = frame.superBox?.frame;
    if (owner !== undefined && owner !== frame) {
      return frame.superBox!.initialized;
    }
    if (frame.derived) {
      return frame.superBox !== undefined
        ? frame.superBox.initialized
        : frame.thisInitialized;
    }
    return true;
  };

  const superBindTargetOf = (frame: Frame): Frame | undefined => {
    const owner = frame.superBox?.frame;
    if (owner !== undefined) return owner;
    return frame.derived ? frame : undefined;
  };

  /** 记录构造调用点反馈：仅跟踪命中/多态降级，不改变构造执行路径。 */
  const recordConstructFeedback = (
    frame: Frame,
    opPc: number,
    callee: unknown,
  ): void => {
    const calleeObj =
      callee !== null &&
      (typeof callee === "object" || typeof callee === "function")
        ? callee
        : undefined;
    if (calleeObj === undefined) {
      const site = feedback.constructSiteAt(frame.functionId, opPc);
      site.misses++;
      site.lastKind = "other";
      return;
    }
    if (
      feedback.lookupConstructSite(
        frame.functionId,
        opPc,
        calleeObj,
        handleEpoch,
      )
    ) {
      return;
    }
    if (typeof callee === "function" && classMeta.has(callee)) {
      feedback.recordConstructSite(
        frame.functionId,
        opPc,
        calleeObj,
        "vm",
        handleEpoch,
      );
    } else if (isRegHandle(callee)) {
      feedback.recordConstructSite(
        frame.functionId,
        opPc,
        calleeObj,
        "vm",
        handleEpoch,
        callee.functionId,
        module.functions[callee.functionId]?.flags ?? 0,
        callee.env,
      );
    } else if (typeof callee === "function") {
      feedback.recordConstructSite(
        frame.functionId,
        opPc,
        calleeObj,
        "host",
        handleEpoch,
      );
    } else {
      const site = feedback.constructSiteAt(frame.functionId, opPc);
      site.misses++;
      site.lastKind = "other";
    }
  };

  const isObjectLike = (v: unknown): v is object =>
    (typeof v === "object" && v !== null) || typeof v === "function";

  const trackObject = (v: unknown): void => {
    if (isObjectLike(v)) vmObjects.add(v);
  };

  const isTrackedObject = (v: unknown): v is object =>
    isObjectLike(v) && vmObjects.has(v);

  const addBrand = (target: unknown, brand: unknown): void => {
    if (!isObjectLike(target) || brand === undefined) return;
    let set = objectBrands.get(target as object);
    if (!set) {
      set = new Set<unknown>();
      objectBrands.set(target as object, set);
    }
    set.add(brand);
  };

  const hasBrand = (target: unknown, brand: unknown): boolean => {
    if (!isObjectLike(target) || brand === undefined) return false;
    const set = objectBrands.get(target as object);
    return set !== undefined && set.has(brand);
  };

  // 从接收者携带的品牌（类原型 / 类句柄）上读取私有 mangled 成员。
  // return-override 返回普通对象，私有方法/访问器挂在类原型而非其原型链上。
  const readPrivateFromBrand = (
    base: object,
    propKey: string,
  ): { found: true; value: unknown } | undefined => {
    const set = objectBrands.get(base);
    if (!set) return undefined;
    for (const brand of set) {
      if (!isObjectLike(brand)) continue;
      let cur: unknown = brand;
      while (cur !== null && cur !== undefined) {
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(cur, propKey);
        } catch {
          desc = undefined;
        }
        if (desc !== undefined) {
          if (typeof desc.get === "function") {
            return { found: true, value: desc.get.call(base) };
          }
          if (Object.prototype.hasOwnProperty.call(desc, "value")) {
            return { found: true, value: desc.value };
          }
        }
        try {
          cur = Object.getPrototypeOf(cur);
        } catch {
          break;
        }
      }
    }
    return undefined;
  };

  const scopeOfBrand = (brand: unknown): RegClassScope | undefined => {
    if (!isObjectLike(brand)) return undefined;
    return classScopes.get(brand);
  };

  const accessScopeOf = (brand: unknown): RegClassScope =>
    scopeOfBrand(brand) ?? fallbackClassScope;

  const findPrivateField = (
    pid: number,
    receiver: unknown,
    accessScope: RegClassScope,
  ):
    | { value: unknown; map: WeakMap<object, { value: unknown }> }
    | undefined => {
    if (!isObjectLike(receiver)) return undefined;
    for (
      let scope: RegClassScope | undefined = accessScope;
      scope !== undefined;
      scope = scope.parent
    ) {
      const map = privateFieldsByScope.get(scope)?.get(pid);
      const record = map?.get(receiver);
      if (record !== undefined && map !== undefined) {
        return { value: record.value, map };
      }
    }
    return undefined;
  };

  const readPrivate = (
    pid: number,
    receiver: unknown,
    brand: unknown,
  ): { value: unknown } => {
    if (!isObjectLike(receiver)) {
      throw new TypeError(
        "Byteveil VM: cannot read private field without an instance from the declaring class",
      );
    }
    const found = findPrivateField(pid, receiver, accessScopeOf(brand));
    if (found === undefined) {
      throw new TypeError(
        "Byteveil VM: cannot read private field without an instance from the declaring class",
      );
    }
    return { value: found.value };
  };

  const findPrivateStatic = (
    pid: number,
    accessScope: RegClassScope,
  ): { scope: RegClassScope; map: Map<number, unknown> } | undefined => {
    for (
      let scope: RegClassScope | undefined = accessScope;
      scope !== undefined;
      scope = scope.parent
    ) {
      const map = privateStaticByScope.get(scope);
      if (map !== undefined && map.has(pid)) return { scope, map };
    }
    return undefined;
  };

  const makeFrame = (
    fid: number,
    argv: readonly unknown[],
    thisValue: unknown,
    capturedEnv: Env | undefined,
    opts: FrameOptions = {},
  ): Frame => {
    const fn = module.functions[fid];
    if (!fn) throw new Error(`Byteveil VM: invalid function index ${fid}`);

    // 内部数组用裸数组 + 下标写入：既保持快速模式，又不会被用户安装在
    // Array.prototype / Object.prototype 上的数字属性拦截。
    // 池元素是裸数组，没有 push/pop 方法；直接下标存取代掉 Array.prototype
    // 的间接调用，并用简单循环清零寄存器（小数组比 fill.call 更快）。
    const registerCount = fn.registerCount;
    const pool = regPools[registerCount];
    let regs: unknown[];
    if (pool !== undefined && pool.length > 0) {
      const last = pool.length - 1;
      regs = pool[last] as unknown[];
      pool[last] = undefined!;
      pool.length = last;
    } else {
      regs = createBareArray<unknown>(registerCount);
    }
    for (let i = 0; i < registerCount; i++) regs[i] = undefined;
    const slotCount = fn.slotCount;
    const cellPool = cellPools[slotCount];
    let cells: Cell[];
    if (cellPool !== undefined && cellPool.length > 0) {
      const last = cellPool.length - 1;
      cells = cellPool[last]!;
      cellPool[last] = undefined!;
      cellPool.length = last;
    } else {
      cells = createBareArray<Cell>(slotCount);
    }
    for (let i = 0; i < fn.slotCount; i++) {
      const c = cells[i];
      if (c) {
        c.value = undefined;
        c.state = 0;
      } else {
        cells[i] = { value: undefined, state: 0 };
      }
    }
    for (let i = 0; i < fn.paramCount; i++) {
      cells[i]!.value = argv[i];
      cells[i]!.state = INIT;
    }
    const rawHome = opts.homeObject;

    // 新语义下 homeObject 是方法真正的 [[HomeObject]]，LOAD_HOME 再对其取原型；
    // 兼容旧 load-dynamic-home 标记时把接收者当作 home（super 基对象取接收者原型）。
    const homeObject = rawHome === DYNAMIC_HOME ? thisValue : rawHome;
    const strict = (fn.flags & 2) !== 0;
    const isConstruct = opts.isConstruct ?? false;
    const derivedBrand = opts.derivedBrand;
    const isArrow = (fn.flags & 8) !== 0;

    // OrdinaryCallBindThis：非严格函数把 null/undefined 换成全局对象、原始值装箱；
    // 构造调用与严格函数保持原值，派生构造器在 super() 前的 undefined 也必须保留。
    // 箭头函数使用创建点共享的 this 盒子，不做调用参数绑定。
    let boundThis = opts.thisBox !== undefined ? opts.thisBox.value : thisValue;
    if (!isConstruct && !strict && !isArrow) {
      if (thisValue === undefined || thisValue === null) {
        boundThis = globalReceiver;
      } else if (
        typeof thisValue !== "object" &&
        typeof thisValue !== "function"
      ) {
        boundThis = Object(thisValue);
      }
    }
    const frame: Frame = {
      functionId: fid,
      fn,
      code: fn.code,
      pc: 0,
      regs,
      env: { cells, parent: capturedEnv },

      // 内部调用点都传入新分配的数组；入口在 executeRegModule 处复制外部 args。
      argv,
      thisValue: boundThis,
      pendingDest: -1,
      brand: opts.brand,
      homeObject,
      derived: opts.derived ?? false,
      strict,
      thisInitialized:
        opts.thisBox !== undefined
          ? (opts.thisBox.initialized ?? opts.thisInitialized ?? true)
          : (opts.thisInitialized ?? true),
      isConstruct,
      constructInstance: opts.constructInstance,
      newTargetProto: opts.newTargetProto,
      newTarget: opts.newTarget,
      derivedBrand,
      callee: opts.callee,
      thisBox:
        opts.thisBox !== undefined
          ? opts.thisBox
          : { value: boundThis, initialized: opts.thisInitialized ?? true },
      superBox: opts.superBox,
      superBindTarget: opts.superBindTarget,
      disposeErrors: undefined,
      handlerCompletion: undefined,
      madeClosure: false,
    };
    if (frame.derived && frame.superBox === undefined) {
      frame.superBox = { initialized: frame.thisInitialized, frame };
    }
    if (frame.superBox !== undefined && frame.superBox.frame === undefined) {
      frame.superBox.frame = frame;
    }
    return frame;
  };

  const createState = (
    fid: number,
    argv: readonly unknown[],
    thisValue: unknown,
    capturedEnv?: Env,
    opts: FrameOptions = {},
  ): ExecState => {
    const frames = createBareArray<Frame>();
    frames[0] = makeFrame(fid, argv, thisValue, capturedEnv, opts);
    return { frames };
  };

  const loadCell = (cell: Cell | undefined, depthError: string): Cell => {
    if (!cell) throw new Error(depthError);
    const st = cell.state;
    if ((st & INIT) === 0) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    return cell;
  };

  const storeCell = (
    cell: Cell | undefined,
    value: unknown,
    strict = false,
  ): void => {
    if (!cell) throw new Error("Byteveil VM: cell index out of range");
    const st = cell.state;
    if (st & CONST) {
      throw new TypeError("Assignment to constant variable");
    }
    if (st & FN_NAME) {
      // 命名函数表达式名称为不可变绑定：严格模式抛错，非严格静默忽略。
      if (strict) throw new TypeError("Assignment to constant variable");
      return;
    }
    if ((st & TDZ) !== 0 && (st & INIT) === 0) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    cell.value = value;
    cell.state = st | INIT;
  };

  const resolveEnv = (frame: Frame, depth: number): Env => {
    let env: Env | undefined = frame.env;
    for (let d = 0; d < depth; d++) {
      env = env?.parent;
      if (!env) {
        throw new Error(
          `Byteveil VM: environment depth out of range: ${depth}`,
        );
      }
    }
    return env!;
  };

  const accessCell = (
    frame: Frame,
    depth: number,
    slot: number,
  ): Cell | undefined => resolveEnv(frame, depth).cells[slot];

  /** 按 DisposeResources / SuppressedError 规范折叠释放异常链。 */
  const foldDisposeErrors = (
    completion: unknown,
    errors: readonly unknown[],
  ): unknown => {
    const SuppressedError = (globals as Record<string, unknown>)
      .SuppressedError;
    let result: unknown = completion;
    for (const error of errors) {
      if (result === undefined) {
        result = error;
      } else if (typeof SuppressedError === "function") {
        // DisposeResources 规范用固定描述构造 SuppressedError，而非默认空消息。
        result = Reflect.construct(SuppressedError, [
          error,
          result,
          "An error was suppressed during disposal",
        ]);
      } else {
        result = error;
      }
    }
    return result;
  };

  /**
   * 帧上待处理的释放异常在异常退出时与当前完成合并。
   * return 完成信号（生成器 .return）不作为 SuppressedError 的 suppressed：
   * 原生在释放失败时直接以释放异常拒绝/抛出。
   */
  const takeDisposeCompletion = (fr: Frame, thrown: unknown): unknown => {
    const pending = fr.disposeErrors;
    if (pending === undefined || pending.length === 0) return thrown;
    fr.disposeErrors = undefined;
    const completion = thrown instanceof ReturnSignal ? undefined : thrown;
    const folded = foldDisposeErrors(completion, pending);
    return folded === undefined ? thrown : folded;
  };

  /** 异常分发：在当前帧或调用方查找异常表项，命中后写好异常寄存器并跳转。 */
  const dispatchThrow = (
    state: ExecState,
    thrown: unknown,
    startPc: number,
  ): { handled: boolean; thrown: unknown } => {
    let ip = startPc;
    let current = thrown;
    const entries = module.exceptions ?? [];
    while (state.frames.length > 0) {
      const fr = state.frames[state.frames.length - 1]!;

      // return 完成信号不能被用户 catch 捕获，只允许进入 finally 清理处理器。
      const isCompletion = current instanceof ReturnSignal;
      for (const entry of entries) {
        if (isCompletion && entry.kind !== "finally") continue;
        if (
          entry.functionId === fr.functionId &&
          ip >= entry.start &&
          ip < entry.end
        ) {
          current = takeDisposeCompletion(fr, current);
          fr.handlerCompletion = current;
          fr.regs[entry.handlerReg] = current;
          fr.pc = entry.handler;
          return { handled: true, thrown: current };
        }
      }

      // 离开当前帧时把帧上的释放异常与当前异常合并，再交给调用方查找。
      current = takeDisposeCompletion(fr, current);
      {
        const registerCount = fr.fn.registerCount;
        let p = regPools[registerCount];
        if (p === undefined) {
          p = createBareArray<unknown[]>();
          regPools[registerCount] = p;
        }
        p[p.length] = fr.regs as unknown[];
      }
      state.frames.length--;
      const caller = state.frames[state.frames.length - 1];
      if (!caller) return { handled: false, thrown: current };

      // 调用方停在 CALL 指令之后；退一格落在 CALL 指令范围内。
      ip = caller.pc - 1;
    }
    return { handled: false, thrown: current };
  };

  /**
   * 创建可被宿主调用的寄存器函数句柄。
   *
   * 普通函数用真正的函数表达式，使其既可被宿主 `new` / `Reflect.construct`，
   * 也有普通函数应有的 `prototype`（`class extends VM 函数` 依赖它）；箭头函数、
   * 方法、访问器、生成器与 async 函数则用不可构造的对象方法提取形式，
   * 保持原生 `new` 抛 TypeError。
   */
  function createHandle(
    fid: number,
    env?: Env,
    constructable?: boolean,
  ): RegHandle {
    const meta = module.functions[fid];
    const flags = meta?.flags ?? 0;
    const canConstruct =
      constructable ?? (meta !== undefined && (flags & (1 | 4 | 8)) === 0);
    let fn: RegHandle;
    if (canConstruct) {
      const wrapper = function (this: unknown, ...args: unknown[]): unknown {
        if (new.target !== undefined) {
          return constructValue(
            wrapper as unknown as RegHandle,
            args,
            new.target,
          );
        }
        return callValue(wrapper, this, args);
      } as unknown as RegHandle;
      fn = wrapper;
    } else {
      const method = {
        __bvInvoke(this: unknown, ...args: unknown[]): unknown {
          return callValue(fn, this, args);
        },
      }.__bvInvoke;
      fn = method as unknown as RegHandle;
      nonConstructableHandles.add(fn);
    }
    regHandles.add(fn as object);
    Object.defineProperties(fn, {
      __byteveilReg: { value: true },
      functionId: { value: fid },
      env: { value: env, writable: true, configurable: true },
    });

    // name / length 必须与原生函数形态一致：匿名函数的 name 留空串，
    // 由调用点的 SET_FUNCTION_NAME 按 SetFunctionName 推断写入。
    Object.defineProperty(fn, "name", {
      value: meta?.name ?? "",
      writable: false,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(fn, "length", {
      value: meta?.length ?? meta?.paramCount ?? 0,
      writable: false,
      enumerable: false,
      configurable: true,
    });
    if ((flags & 4) !== 0) {
      // 生成器 / 异步生成器函数原型链与自有 prototype 对象。
      const isAsyncGen = (flags & 1) !== 0;
      Object.setPrototypeOf(
        fn,
        isAsyncGen ? ASYNC_GENERATOR_FUNCTION_PROTO : GENERATOR_FUNCTION_PROTO,
      );
      Object.defineProperty(fn, "prototype", {
        value: Object.create(
          isAsyncGen ? ASYNC_GENERATOR_OBJECT_PROTO : GENERATOR_OBJECT_PROTO,
        ),
        writable: true,
        enumerable: false,
        configurable: false,
      });
    } else if ((flags & 1) !== 0) {
      Object.setPrototypeOf(fn, ASYNC_FUNCTION_PROTO);
    }
    return fn;
  }

  /** 外部函数引用（makeVMFunction）：按 functionId 映射为同模块函数句柄。 */
  const resolveExternalHandle = (value: unknown): unknown => {
    if (
      value !== null &&
      typeof value === "object" &&
      Object.hasOwn(value, "__byteveilFnRef") &&
      (value as { __byteveilFnRef?: unknown }).__byteveilFnRef === true
    ) {
      const fid = (value as { functionId?: unknown }).functionId;
      if (typeof fid === "number" && module.functions[fid] !== undefined) {
        let cached = externalHandles.get(value);
        if (!cached) {
          cached = createHandle(fid);
          externalHandles.set(value, cached);
        }
        return cached;
      }
    }
    return value;
  };

  /**
   * 宿主 `new C()` / `Reflect.construct(C, ...)` 入口：按类元数据在新状态中执行构造器。
   * 与 ROP.CONSTRUCT 共用 beginConstruct 的语义（派生类延迟 this、new.target 传播）。
   */
  function constructHostClass(
    meta: ClassMeta,
    callee: object,
    argv: readonly unknown[],
    newTarget: object,
  ): unknown {
    const derives = meta.superCtor !== undefined;
    const ntProtoRaw = (newTarget as { prototype?: unknown }).prototype;
    let realmProto: unknown = Object.prototype;
    try {
      const fnProto = Object.getPrototypeOf(newTarget);
      const objProto = Object.getPrototypeOf(fnProto);
      if (isObjectLike(objProto)) realmProto = objProto;
    } catch {
      realmProto = Object.prototype;
    }
    const newTargetProto = isObjectLike(ntProtoRaw)
      ? ntProtoRaw
      : isObjectLike(realmProto)
        ? realmProto
        : Object.prototype;
    if (meta.ctorId < 0) {
      if (derives) {
        const sup = meta.superCtor;
        if (typeof sup === "function" && classMeta.has(sup)) {
          const result = constructHostClass(
            classMeta.get(sup)!,
            sup,
            argv,
            newTarget,
          );
          if (isObjectLike(result)) addBrand(result, meta.proto);
          return result;
        }
        if (typeof sup === "function" || isRegHandle(sup)) {
          if (sup === Function) {
            assertNoDynamicCodeConstruct(
              sup,
              isFunctionSubclassNewTarget(newTarget),
            );
          }

          const result = Reflect.construct(
            sup as new (...a: unknown[]) => unknown,
            argv,
            newTarget as new (...a: unknown[]) => unknown,
          );
          if (isObjectLike(result)) addBrand(result, meta.proto);
          return result;
        }
        throw new TypeError("Class extends value is not a constructor or null");
      }
      const instance = Object.create(newTargetProto) as object;
      addBrand(instance, meta.proto);
      return instance;
    }
    const instance = Object.create(newTargetProto) as object;

    const state = createState(
      meta.ctorId,
      argv,
      derives ? undefined : instance,
      meta.env,
      {
        brand: meta.proto,
        homeObject: meta.proto,
        derived: derives,
        thisInitialized: !derives,
        isConstruct: true,
        constructInstance: instance,
        newTargetProto,
        newTarget,
        callee,
      },
    );
    return finishSync(state, runState(state));
  }

  const makeClassObject = (
    proto: unknown,
    ctorId: number,
    superCtor: unknown,
    env: Env | undefined,
    enclosingBrand: unknown,
  ): object => {
    if (!isObjectLike(proto)) {
      throw new TypeError("Class prototype must be an object");
    }

    // 每次类求值创建独立作用域；词法外层类品牌作为 parent，使嵌套类的
    // 外层私有名访问仍然可见，而两次独立求值互不共享身份。
    const scope: RegClassScope = {
      parent: scopeOfBrand(enclosingBrand),
      hasPrivateMethods:
        isObjectLike(proto) &&
        Object.getOwnPropertyNames(proto as object).some((k) =>
          k.startsWith("__bvP"),
        ),
    };
    classScopes.set(proto, scope);
    const C = function (this: unknown, ...args: unknown[]): unknown {
      if (new.target === undefined) {
        throw new TypeError(
          "Class constructor cannot be invoked without 'new'",
        );
      }
      return constructHostClass(classMeta.get(C)!, C, args, new.target);
    };
    Object.defineProperty(C, "prototype", { value: proto, writable: false });
    const ctorFn = ctorId >= 0 ? module.functions[ctorId] : undefined;
    const ctorLength = ctorFn?.length ?? ctorFn?.paramCount ?? 0;
    Object.defineProperty(C, "length", {
      value: ctorLength,
      writable: false,
      enumerable: false,
      configurable: true,
    });
    classMeta.set(C, {
      ctorId,
      env,
      proto,
      superCtor,
      brand: proto,
    });
    classScopes.set(C, scope);
    scope.staticBrand = C;
    trackObject(proto);
    trackObject(C);
    const desc = Object.getOwnPropertyDescriptor(proto, "constructor");
    if (
      desc === undefined ||
      (desc as { value?: unknown }).value === undefined
    ) {
      Object.defineProperty(proto, "constructor", {
        value: C,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
    if (superCtor !== undefined && superCtor !== null) {
      Object.setPrototypeOf(C, superCtor as object);
    }
    addBrand(C, C);
    return C;
  };

  /** 把父构造器返回对象绑定为 super() 的 this；重复 super() 在此抛 ReferenceError。 */
  const applySuperBind = (target: Frame, result: unknown): void => {
    if (target.thisInitialized) {
      throw new ReferenceError("Byteveil VM: super() may only be called once");
    }
    target.thisInitialized = true;
    target.thisValue = result;
    target.thisBox.value = result;
    target.thisBox.initialized = true;
    target.constructInstance = result;
    if (target.superBox !== undefined) target.superBox.initialized = true;
    if (isObjectLike(result)) addBrand(result, target.brand);
  };

  /** 原子地完成帧：先退帧再抛边界错误，避免构造器体内的 try/catch 误捕获。 */
  const completeFrame = (
    state: ExecState,
    fr: Frame,
    value: unknown,
  ): { top: boolean; value: unknown } => {
    let result: unknown = value;
    let boundaryError: unknown;
    if (fr.isConstruct) {
      if (fr.derived) {
        if (value === undefined) {
          if (!fr.thisInitialized) {
            boundaryError = new ReferenceError(
              "Byteveil VM: derived constructor returned without calling super()",
            );
          } else {
            result = fr.constructInstance;
          }
        } else if (isObjectLike(value)) {
          result = value;
        } else {
          boundaryError = new TypeError(
            "Byteveil VM: derived constructor may only return an object or undefined",
          );
        }
      } else {
        result = isObjectLike(value) ? value : fr.constructInstance;
      }
    }
    state.frames.length--;
    {
      const registerCount = fr.fn.registerCount;
      let p = regPools[registerCount];
      if (p === undefined) {
        p = createBareArray<unknown[]>();
        regPools[registerCount] = p;
      }
      p[p.length] = fr.regs as unknown[];
    }
    if (!fr.madeClosure && !escapedEnvs.has(fr.env as object)) {
      const cellArr = fr.env.cells;
      if (cellArr) {
        const slotCount = fr.fn.slotCount;
        let cp = cellPools[slotCount];
        if (cp === undefined) {
          cp = createBareArray<Cell[]>();
          cellPools[slotCount] = cp;
        }
        cp[cp.length] = cellArr;
      }
    }

    if (boundaryError !== undefined) throw boundaryError;
    if (fr.superBindTarget !== undefined) {
      applySuperBind(fr.superBindTarget, result);
    }
    if (isObjectLike(result) && fr.derivedBrand !== undefined) {
      addBrand(result, fr.derivedBrand);
    }
    if (fr.isConstruct && isObjectLike(result)) {
      const scope = scopeOfBrand(fr.brand);
      if (scope?.hasPrivateMethods) {
        if (!Object.isExtensible(result as object)) {
          throw new TypeError(
            "Byteveil VM: cannot add private method to a non-extensible object",
          );
        }
        let set = privateMethodInstalls.get(scope);
        if (!set) {
          set = new WeakSet();
          privateMethodInstalls.set(scope, set);
        }
        if (set.has(result as object)) {
          throw new TypeError(
            "Byteveil VM: cannot initialize private method twice",
          );
        }
        set.add(result as object);
      }
    }
    const caller = state.frames[state.frames.length - 1];
    if (!caller) return { top: true, value: result };
    caller.regs[caller.pendingDest] = result;
    return { top: false, value: undefined };
  };

  const beginConstruct = (
    state: ExecState,
    callee: unknown,
    argv: unknown[],
    rd: number,
    opts: {
      newTarget?: unknown;
      newTargetProto?: object;
      superBindTarget?: Frame;
      derivedBrand?: unknown;
    } = {},
  ): void => {
    const cur = state.frames[state.frames.length - 1]!;
    const bindTarget = opts.superBindTarget;
    if (typeof callee === "function" && !isRegHandle(callee)) {
      const meta = classMeta.get(callee);
      if (meta) {
        const derives = meta.superCtor !== undefined;
        const nt = opts.newTarget ?? callee;
        const instanceProto = opts.newTargetProto ?? meta.proto;
        if (meta.ctorId < 0) {
          if (derives) {
            beginConstruct(state, meta.superCtor, argv, rd, {
              newTarget: nt,
              newTargetProto: instanceProto,
              superBindTarget: bindTarget,
              derivedBrand: opts.derivedBrand ?? meta.proto,
            });
            return;
          }
          const inst = Object.create(instanceProto) as object;
          trackObject(inst);
          addBrand(inst, meta.proto);
          if (
            opts.derivedBrand !== undefined &&
            opts.derivedBrand !== meta.proto
          ) {
            addBrand(inst, opts.derivedBrand);
          }
          if (bindTarget !== undefined) applySuperBind(bindTarget, inst);
          cur.regs[rd] = inst;
          return;
        }
        const instance = Object.create(instanceProto) as object;
        trackObject(instance);
        cur.pendingDest = rd;
        state.frames[state.frames.length] = makeFrame(
          meta.ctorId,
          argv,
          derives ? undefined : instance,
          meta.env,
          {
            brand: meta.proto,
            homeObject: meta.proto,
            derived: derives,
            thisInitialized: !derives,
            isConstruct: true,
            constructInstance: instance,
            newTargetProto: instanceProto,
            newTarget: nt,
            callee,
            superBindTarget: bindTarget,
            derivedBrand: opts.derivedBrand,
          },
        );
        return;
      }
      const nt = opts.newTarget ?? callee;
      assertNoDynamicCodeConstruct(callee, isFunctionSubclassNewTarget(nt));

      const constructed = Reflect.construct(
        callee as new (...a: unknown[]) => unknown,
        argv,
        nt as new (...a: unknown[]) => unknown,
      );
      if (bindTarget !== undefined) applySuperBind(bindTarget, constructed);
      cur.regs[rd] = constructed;
      return;
    }
    if (isRegHandle(callee)) {
      if (nonConstructableHandles.has(callee)) {
        throw new TypeError(`${String(callee)} is not a constructor`);
      }
      const handle = callee as RegHandle & { prototype?: object };
      let proto = handle.prototype;
      if (!isObjectLike(proto)) {
        proto = {};
        Object.defineProperty(proto, "constructor", {
          value: handle,
          writable: true,
          configurable: true,
        });
        Object.defineProperty(handle, "prototype", {
          value: proto,
          writable: true,
          configurable: false,
        });
      }
      const instance = Object.create(opts.newTargetProto ?? proto) as object;
      trackObject(instance);
      cur.pendingDest = rd;
      state.frames[state.frames.length] = makeFrame(
        callee.functionId,
        argv,
        instance,
        callee.env,
        {
          brand: handleBrands.get(callee),
          homeObject: handleHomes.get(callee),
          isConstruct: true,
          constructInstance: instance,
          newTarget: opts.newTarget ?? callee,
          callee,
          superBindTarget: bindTarget,
        },
      );
      return;
    }
    throw new TypeError(`${String(callee)} is not a constructor`);
  };

  /** 异常路由：如果 completeFrame 已经退帧，就从调用方 CALL 处查找处理器。 */
  const routeThrow = (
    state: ExecState,
    thrown: unknown,
    fallbackPc: number,
    originFrame: Frame,
  ): { handled: boolean; thrown: unknown } => {
    const top = state.frames[state.frames.length - 1];
    const startPc =
      top !== undefined && top !== originFrame
        ? Math.max(0, top.pc - 1)
        : fallbackPc;
    return dispatchThrow(state, thrown, startPc);
  };
  const runState = function* (state: ExecState): RegDriving {
    for (;;) {
      const frame = state.frames[state.frames.length - 1];
      if (!frame) return undefined;
      const code = frame.code;
      const regs = frame.regs;
      let env: Env = frame.env;
      let cells: Cell[] = env.cells;
      if (frame.pc >= code.length) {
        // 自然结束：没有显式返回值的函数返回 undefined（构造器返回实例）。
        try {
          const done = completeFrame(state, frame, undefined);
          if (done.top) return done.value;
        } catch (thrown) {
          const dispatched = routeThrow(state, thrown, frame.pc, frame);
          if (!dispatched.handled) throw dispatched.thrown;
        }
        continue;
      }
      const opPc = frame.pc;
      try {
        const op = code[frame.pc++]!;
        // 按动态执行频次把热指令排在前面：巨型 switch 的分支布局更紧凑，
        // 热路径跳转距离更短，指令缓存局部性显著改善（不改变任何语义）。
        switch (op) {
          case ROP.LD_CONST: {
            const rd = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            regs[rd] = module.constants[k];
            break;
          }

          case ROP.LD_UNDEFINED: {
            const rd = readRegOperand(frame);
            regs[rd] = undefined;
            break;
          }

          case ROP.MOV: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            regs[rd] = regs[rs];
            break;
          }

          case ROP.LOAD_LOCAL: {
            const rd = readRegOperand(frame);
            const slot = readRegOperand(frame);
            regs[rd] = loadCell(
              cells[slot],
              "Byteveil VM: cell index out of range",
            ).value;
            break;
          }

          case ROP.STORE_LOCAL: {
            const slot = readRegOperand(frame);
            const rs = readRegOperand(frame);
            storeCell(cells[slot], regs[rs], frame.strict);
            break;
          }

          case ROP.INIT_BINDING: {
            const slot = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const cell = cells[slot];
            if (!cell) throw new Error("Byteveil VM: cell index out of range");
            cell.value = regs[rs];
            cell.state |= INIT;
            break;
          }

          case ROP.MARK_TDZ: {
            const slot = readRegOperand(frame);
            const cell = cells[slot];
            if (cell) cell.state = (cell.state | TDZ) & ~INIT;
            break;
          }

          case ROP.COPY_LOCAL: {
            const dst = readRegOperand(frame);
            const src = readRegOperand(frame);

            const value = loadCell(
              cells[src],
              "Byteveil VM: cell index out of range",
            ).value;
            storeCell(cells[dst], value, frame.strict);
            break;
          }

          case ROP.ADD:
          case ROP.SUB:
          case ROP.MUL:
          case ROP.DIV:
          case ROP.MOD:
          case ROP.EXP:
          case ROP.BIT_AND:
          case ROP.BIT_OR:
          case ROP.BIT_XOR:
          case ROP.SHL:
          case ROP.SHR:
          case ROP.USHR:
          case ROP.EQ:
          case ROP.NEQ:
          case ROP.SEQ:
          case ROP.SNEQ:
          case ROP.LT:
          case ROP.GT:
          case ROP.LE:
          case ROP.GE:
          case ROP.IN:
          case ROP.INSTANCEOF: {
            const rd = readRegOperand(frame);
            const a = readRegOperand(frame);
            const b = readRegOperand(frame);

            // ROP 与 BIN_KIND 对 ==/!= 与 ===/!== 的排列顺序不同，
            // 不能只按差值线性映射，否则宽松/严格相等会被对调。
            let kind: BinKind;
            switch (op) {
              case ROP.EQ:
                kind = BIN_KIND.EQ;
                break;

              case ROP.NEQ:
                kind = BIN_KIND.NEQ;
                break;

              case ROP.SEQ:
                kind = BIN_KIND.SEQ;
                break;

              case ROP.SNEQ:
                kind = BIN_KIND.SNEQ;
                break;

              default:
                kind = (op - ROP.ADD + BIN_KIND.ADD) as BinKind;
                break;
            }
            regs[rd] = evaluateBinary(
              frame.functionId,
              opPc,
              kind,
              regs[a],
              regs[b],
            );
            break;
          }

          case ROP.BIN_CONST: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const kind = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            regs[rd] = evaluateBinary(
              frame.functionId,
              opPc,
              kind as BinKind,
              regs[rs],
              module.constants[k] as RegConstant,
            );
            break;
          }

          case ROP.JUMP: {
            const target = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc = target;
            break;
          }

          case ROP.JUMP_IF_FALSE: {
            const cond = readRegOperand(frame);
            const target = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            if (!regs[cond]) frame.pc = target;
            break;
          }

          case ROP.GET_PROP_CONST: {
            const rd = readRegOperand(frame);
            const base = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const receiver = regs[base];
            const key = toPropertyKey(module.constants[k]);
            if (recordBinaryFeedback) {
              regs[rd] = feedback.readPropertyCached(
                frame.functionId,
                opPc,
                receiver,
                key,
                true,
                () => readProp(receiver, key, readPrivateFromBrand),
              );
            } else {
              regs[rd] = readProp(receiver, key, readPrivateFromBrand);
            }
            break;
          }

          case ROP.GET_PROP: {
            const rd = readRegOperand(frame);
            const base = readRegOperand(frame);
            const keyReg = readRegOperand(frame);
            const key = toPropertyKey(regs[keyReg]);
            // 属性读取走内联缓存：只缓存被 VM 跟踪对象上的自有数据属性，
            // getter / Proxy / 原型链变化均会回退到通用读取，语义不变。
            // 未跟踪（宿主）对象不参与缓存，直接读取。
            regs[rd] = feedback.readPropertyCached(
              frame.functionId,
              opPc,
              regs[base],
              key,
              isTrackedObject(regs[base]),
              () => readProp(regs[base], key, readPrivateFromBrand),
            );
            break;
          }

          case ROP.SET_PROP: {
            const base = readRegOperand(frame);
            const key = readRegOperand(frame);
            const value = readRegOperand(frame);
            const obj = regs[base];
            if (obj === null || obj === undefined) {
              throw new TypeError(`cannot set property of ${String(obj)}`);
            }
            const propKey = toPropertyKey(regs[key]);
            const propValue = regs[value];
            if (typeof propKey === "string" && propKey.startsWith("__bvP")) {
              let cur: unknown = obj;
              let found = false;
              while (cur !== null && cur !== undefined) {
                try {
                  if (
                    Object.prototype.hasOwnProperty.call(Object(cur), propKey)
                  ) {
                    found = true;
                    break;
                  }
                } catch {
                  break;
                }
                try {
                  cur = Object.getPrototypeOf(cur);
                } catch {
                  break;
                }
              }
              if (!found) {
                throw new TypeError(
                  "Byteveil VM: cannot set private member on an object which did not contain it",
                );
              }
            }
            feedback.writePropertyCached(
              frame.functionId,
              opPc,
              obj,
              propKey,
              propValue,
              isTrackedObject(obj),
              () => {
                // 用 Reflect.set 拿回 [[Set]] 成功与否：运行时模块本身是严格模式，
                // 直接赋值会让用户 sloppy 代码在只读属性上错误地抛 TypeError。
                // 原始值接收者也要走 ToObject 后的 [[Set]]：原型链上的 Proxy
                // set 陷阱可被观察，且 receiver 保持原始值。
                const ok = Reflect.set(
                  Object(obj),
                  propKey,
                  propValue,
                  obj as object,
                );
                if (!ok && frame.strict) {
                  throw new TypeError(
                    `Cannot assign to read only property '${String(propKey)}' of ${typeof obj}`,
                  );
                }
              },
            );
            break;
          }

          case ROP.LOAD_GLOBAL: {
            const rd = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const name = module.constants[k];
            if (typeof name !== "string") {
              throw new Error("Byteveil VM: invalid global name constant");
            }

            // 全局词法环境优先于全局对象属性（realm 内跨执行器共享同一份词法表）。
            if (globalLex.has(name)) {
              regs[rd] = loadCell(
                globalLex.get(name),
                "Byteveil VM: cell index out of range",
              ).value;
            } else {
              const fid = fnByName.get(name);
              if (fid !== undefined) {
                let handle = handles.get(fid);
                if (!handle) {
                  handle = createHandle(fid);
                  handles.set(fid, handle);
                }
                regs[rd] = handle;
              } else if (isHostLexical(name)) {
                regs[rd] = readHostLexical(name);
              } else if (name in globals) {
                const receiver = Object.hasOwn(globals, name)
                  ? globals
                  : globalReceiver;
                regs[rd] = Reflect.get(globals, name, receiver);
              } else {
                throw new ReferenceError(`${name} is not defined`);
              }
            }
            break;
          }

          case ROP.LOAD_THIS: {
            const rd = readRegOperand(frame);
            regs[rd] = frame.thisBox.value;
            break;
          }

          case ROP.CALL: {
            const rd = readRegOperand(frame);
            const calleeReg = readRegOperand(frame);
            const thisReg = readRegOperand(frame);
            const argStart = readRegOperand(frame);
            const argc = readRegOperand(frame);
            const callee = resolveExternalHandle(regs[calleeReg]);
            const thisArg = regs[thisReg];
            const argv = createBareArray<unknown>(argc);
            for (let i = 0; i < argc; i++) argv[i] = regs[argStart + i];
            const calleeObj =
              callee !== null &&
              (typeof callee === "object" || typeof callee === "function")
                ? callee
                : undefined;
            const cached =
              calleeObj === undefined
                ? undefined
                : feedback.lookupCallSite(
                    frame.functionId,
                    opPc,
                    calleeObj,
                    handleEpoch,
                  );
            if (cached !== undefined) {
              if (cached.kind === "vm") {
                invokeHandleMeta(
                  calleeObj as RegHandle,
                  argv,
                  thisArg,
                  frame,
                  rd,
                  state,
                  cached.functionId!,
                  cached.flags!,
                  cached.env as Env | undefined,
                  handleBrands.get(calleeObj!),
                  handleHomes.get(calleeObj!),
                );
              } else {
                assertNoDynamicCode(calleeObj);
                regs[rd] = Reflect.apply(
                  calleeObj as (...a: unknown[]) => unknown,
                  thisArg,
                  argv,
                );
              }
            } else if (isRegHandle(callee)) {
              const flags = module.functions[callee.functionId]?.flags ?? 0;
              feedback.recordCallSite(
                frame.functionId,
                opPc,
                callee,
                "vm",
                handleEpoch,
                callee.functionId,
                flags,
                callee.env,
              );
              invokeHandleMeta(
                callee,
                argv,
                thisArg,
                frame,
                rd,
                state,
                callee.functionId,
                flags,
                callee.env,
                handleBrands.get(callee),
                handleHomes.get(callee),
              );
            } else if (typeof callee === "function") {
              assertNoDynamicCode(callee);
              feedback.recordCallSite(
                frame.functionId,
                opPc,
                callee,
                "host",
                handleEpoch,
              );
              regs[rd] = Reflect.apply(
                callee as (...a: unknown[]) => unknown,
                thisArg,
                argv,
              );
            } else {
              const site = feedback.callSiteAt(frame.functionId, opPc);
              site.misses++;
              site.lastKind = "other";
              throw new TypeError(`${String(callee)} is not a function`);
            }
            break;
          }

          case ROP.RETURN: {
            const rvReg = readRegOperand(frame);
            const value = regs[rvReg];
            const done = completeFrame(state, frame, value);
            if (done.top) return done.value;
            break;
          }

          case ROP.LOAD_UP: {
            const rd = readRegOperand(frame);
            const depth = readRegOperand(frame);
            const slot = readRegOperand(frame);
            const _cell = accessCell(frame, depth, slot);
            regs[rd] = loadCell(
              _cell,
              "Byteveil VM: cell index out of range",
            ).value;
            break;
          }

          case ROP.CHECK_DISPOSE_ERROR: {
            const errors = frame.disposeErrors;
            if (errors !== undefined && errors.length > 0) {
              frame.disposeErrors = undefined;
              throw foldDisposeErrors(undefined, errors);
            }
            break;
          }

          case ROP.CONSTRUCT: {
            const rd = readRegOperand(frame);
            const calleeReg = readRegOperand(frame);
            const argStart = readRegOperand(frame);
            const argc = readRegOperand(frame);
            const argv = createBareArray<unknown>(argc);
            for (let i = 0; i < argc; i++) argv[i] = regs[argStart + i];
            const callee = resolveExternalHandle(regs[calleeReg]);
            recordConstructFeedback(frame, opPc, callee);
            beginConstruct(state, callee, argv, rd);
            break;
          }

          case ROP.SUPER_CALL: {
            const rd = readRegOperand(frame);
            const calleeReg = readRegOperand(frame);
            const thisReg = readRegOperand(frame);
            const argStart = readRegOperand(frame);
            const argc = readRegOperand(frame);
            const passedCallee = resolveExternalHandle(regs[calleeReg]);

            // GetSuperConstructor：父构造器取自当前构造器函数的 [[Prototype]]，
            // 而非 homeObject 原型链上的 constructor（后者在原型被篡改时会偏离）。
            const derivedCtor = resolveExternalHandle(frame.callee);
            const callee =
              typeof derivedCtor === "function" && classMeta.has(derivedCtor)
                ? Object.getPrototypeOf(derivedCtor)
                : passedCallee;
            const argv = createBareArray<unknown>(argc);
            for (let i = 0; i < argc; i++) argv[i] = regs[argStart + i];
            recordConstructFeedback(frame, opPc, callee);
            const superBindTarget = superBindTargetOf(frame);
            if (
              (typeof callee === "function" && classMeta.has(callee)) ||
              isRegHandle(callee)
            ) {
              beginConstruct(state, callee, argv, rd, {
                newTarget: frame.newTarget ?? callee,
                newTargetProto:
                  frame.newTargetProto ?? (frame.brand as object | undefined),
                superBindTarget,
                derivedBrand: frame.brand,
              });
            } else if (typeof callee === "function") {
              const nt = (frame.newTarget ?? callee) as new (
                ...a: unknown[]
              ) => unknown;
              assertNoDynamicCodeConstruct(
                callee,
                isFunctionSubclassNewTarget(frame.newTarget ?? callee),
              );

              const constructed = Reflect.construct(
                callee as new (...a: unknown[]) => unknown,
                argv,
                nt,
              );
              if (superBindTarget !== undefined) {
                applySuperBind(superBindTarget, constructed);
              }
              regs[rd] = constructed;
            } else {
              void thisReg;
              throw new TypeError(`${String(callee)} is not a constructor`);
            }
            break;
          }

          case ROP.ACCUM_LOCAL: {
            const kind = readRegOperand(frame) as BinKind;
            const firstSlot = readRegOperand(frame);
            const secondSlot = readRegOperand(frame);
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            const tv = firstCell.value;
            const sv = secondCell.value;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof tv === "number" &&
              typeof sv === "number"
            ) {
              next = applyNumericBinary(kind, tv, sv);
            } else if (
              !recordBinaryFeedback &&
              kind === BIN_KIND.ADD &&
              isPrimitiveStringConcat(tv, sv)
            ) {
              next = (tv as string) + (sv as string);
            } else {
              next = evaluateBinary(frame.functionId, opPc, kind, tv, sv);
            }
            storeCell(firstCell, next, frame.strict);
            break;
          }

          case ROP.ACCUM_CONST_LOCAL: {
            const kind = readRegOperand(frame) as BinKind;
            const slot = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const cell = loadCell(
              cells[slot],
              "Byteveil VM: cell index out of range",
            );
            const tv = cell.value;
            const cv = module.constants[k] as RegConstant;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof tv === "number" &&
              typeof cv === "number"
            ) {
              next = applyNumericBinary(kind, tv, cv);
            } else if (
              !recordBinaryFeedback &&
              kind === BIN_KIND.ADD &&
              isPrimitiveStringConcat(tv, cv)
            ) {
              next = (tv as string) + (cv as string);
            } else {
              next = evaluateBinary(frame.functionId, opPc, kind, tv, cv);
            }
            storeCell(cell, next, frame.strict);
            break;
          }

          case ROP.CMP_BRANCH_LOCAL: {
            const kind = readRegOperand(frame) as BinKind;
            const firstSlot = readRegOperand(frame);
            const secondSlot = readRegOperand(frame);
            const target = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            const a = firstCell.value;
            const b = secondCell.value;
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof a === "number" &&
              typeof b === "number"
            ) {
              cond = applyNumericBinary(kind, a, b);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, a, b);
            }
            if (!cond) frame.pc = target;
            break;
          }

          case ROP.CMP_LOCAL_CONST: {
            const kind = readRegOperand(frame) as BinKind;
            const firstSlot = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const target = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const a = firstCell.value;
            const b = module.constants[k] as RegConstant;
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof a === "number" &&
              typeof b === "number"
            ) {
              cond = applyNumericBinary(kind, a, b);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, a, b);
            }
            if (!cond) frame.pc = target;
            break;
          }

          case ROP.INC_CMP_LOCAL: {
            const kind = readRegOperand(frame) as BinKind;
            const firstSlot = readRegOperand(frame);
            const secondSlot = readRegOperand(frame);
            const target = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            const raw = firstCell.value;
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            const inc = typeof v === "bigint" ? v + 1n : v + 1;
            storeCell(firstCell, inc, frame.strict);
            const rhs = secondCell.value;
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof inc === "number" &&
              typeof rhs === "number"
            ) {
              cond =
                kind === BIN_KIND.LT
                  ? inc < rhs
                  : applyNumericBinary(kind, inc, rhs);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, inc, rhs);
            }
            if (!cond) frame.pc = target;
            break;
          }

          case ROP.INC_CMP_LOCAL_PROP_CONST: {
            const kind = readRegOperand(frame) as BinKind;
            const firstSlot = readRegOperand(frame);
            const objectSlot = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const target = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const objectCell = loadCell(
              cells[objectSlot],
              "Byteveil VM: cell index out of range",
            );
            const key = module.constants[k];
            const raw = firstCell.value;
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            const inc = typeof v === "bigint" ? v + 1n : v + 1;
            storeCell(firstCell, inc, frame.strict);
            const prop = readProp(objectCell.value, key, readPrivateFromBrand);
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof inc === "number" &&
              typeof prop === "number"
            ) {
              cond =
                kind === BIN_KIND.LT
                  ? inc < prop
                  : applyNumericBinary(kind, inc, prop);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, inc, prop);
            }
            if (!cond) frame.pc = target;
            break;
          }

          case ROP.FUSED_LOOP_BODY: {
            let p = frame.pc;
            const subkind = code[p]! | (code[p + 1]! << 8);
            const accumSubkind = subkind & 3;
            const cmpIsProp = (subkind & 4) !== 0;
            p += 2;
            const accumKind = (code[p]! | (code[p + 1]! << 8)) as BinKind;
            p += 2;
            const a = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const b = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const c = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const cmpKind = (code[p]! | (code[p + 1]! << 8)) as BinKind;
            p += 2;
            const firstSlot = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const secondSlot = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const keyIdx = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const exitPc = code[p]! | (code[p + 1]! << 8);
            frame.pc = p + 2;
            const cells = env.cells;
            const isPropCmp = cmpIsProp || accumSubkind === 1;
            const keyConst = isPropCmp ? module.constants[keyIdx] : undefined;
            const accumConst =
              accumSubkind === 2 ? module.constants[b] : undefined;
            const targetCell = loadCell(
              cells[a],
              "Byteveil VM: cell index out of range",
            );
            const cmpFirstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            for (;;) {
              const tv0 = targetCell.value;
              let next: unknown;
              if (accumSubkind === 0) {
                const sourceCell = loadCell(
                  cells[b],
                  "Byteveil VM: cell index out of range",
                );
                const tv = tv0;
                const sv = sourceCell.value;
                if (
                  !recordBinaryFeedback &&
                  accumKind <= BIN_KIND.GE &&
                  typeof tv === "number" &&
                  typeof sv === "number"
                ) {
                  next = applyNumericBinary(accumKind, tv, sv);
                } else if (
                  !recordBinaryFeedback &&
                  accumKind === BIN_KIND.ADD &&
                  isPrimitiveStringConcat(tv, sv)
                ) {
                  next = (tv as string) + (sv as string);
                } else {
                  next = evaluateBinary(
                    frame.functionId,
                    opPc,
                    accumKind,
                    tv,
                    sv,
                  );
                }
              } else if (accumSubkind === 1) {
                const baseCell = loadCell(
                  cells[b],
                  "Byteveil VM: cell index out of range",
                );
                const indexCell = loadCell(
                  cells[c],
                  "Byteveil VM: cell index out of range",
                );
                const prop = readProp(
                  baseCell.value,
                  indexCell.value,
                  readPrivateFromBrand,
                );
                const tv = tv0;
                if (
                  !recordBinaryFeedback &&
                  accumKind <= BIN_KIND.GE &&
                  typeof tv === "number" &&
                  typeof prop === "number"
                ) {
                  next = applyNumericBinary(accumKind, tv, prop);
                } else if (
                  !recordBinaryFeedback &&
                  accumKind === BIN_KIND.ADD &&
                  isPrimitiveStringConcat(tv, prop)
                ) {
                  next = (tv as string) + (prop as string);
                } else {
                  next = evaluateBinary(
                    frame.functionId,
                    opPc,
                    accumKind,
                    tv,
                    prop,
                  );
                }
              } else if (accumSubkind === 2) {
                const tv = tv0;
                if (
                  !recordBinaryFeedback &&
                  accumKind <= BIN_KIND.GE &&
                  typeof tv === "number" &&
                  typeof accumConst === "number"
                ) {
                  next = applyNumericBinary(accumKind, tv, accumConst);
                } else if (
                  !recordBinaryFeedback &&
                  accumKind === BIN_KIND.ADD &&
                  isPrimitiveStringConcat(tv, accumConst)
                ) {
                  next = (tv as string) + (accumConst as string);
                } else {
                  next = evaluateBinary(
                    frame.functionId,
                    opPc,
                    accumKind,
                    tv,
                    accumConst as RegConstant,
                  );
                }
              } else {
                const mulFirst = loadCell(
                  cells[b],
                  "Byteveil VM: cell index out of range",
                );
                const mulSecond = loadCell(
                  cells[c],
                  "Byteveil VM: cell index out of range",
                );
                const tv = tv0;
                const fv = mulFirst.value;
                const sv = mulSecond.value;
                if (
                  !recordBinaryFeedback &&
                  typeof tv === "number" &&
                  typeof fv === "number" &&
                  typeof sv === "number"
                ) {
                  next = tv + fv * sv;
                } else {
                  const product = evaluateBinary(
                    frame.functionId,
                    opPc + 1,
                    BIN_KIND.MUL,
                    fv,
                    sv,
                  );
                  next = evaluateBinary(
                    frame.functionId,
                    opPc,
                    BIN_KIND.ADD,
                    tv,
                    product,
                  );
                }
              }
              storeCell(targetCell, next, frame.strict);

              const raw = cmpFirstCell.value;
              const v = typeof raw === "bigint" ? raw : toNumeric(raw);
              const inc = typeof v === "bigint" ? v + 1n : v + 1;
              storeCell(cmpFirstCell, inc, frame.strict);
              let rhs: unknown;
              if (isPropCmp) {
                const obj = loadCell(
                  cells[secondSlot],
                  "Byteveil VM: cell index out of range",
                );
                rhs = readProp(obj.value, keyConst, readPrivateFromBrand);
              } else {
                rhs = secondCell.value;
              }
              let cond: unknown;
              if (
                !recordBinaryFeedback &&
                cmpKind <= BIN_KIND.GE &&
                typeof inc === "number" &&
                typeof rhs === "number"
              ) {
                cond =
                  cmpKind === BIN_KIND.LT
                    ? inc < rhs
                    : applyNumericBinary(cmpKind, inc, rhs);
              } else {
                cond = evaluateBinary(
                  frame.functionId,
                  opPc + 2,
                  cmpKind,
                  inc,
                  rhs,
                );
              }
              if (!cond) {
                frame.pc = exitPc;
                break;
              }
            }
            break;
          }

          case ROP.NOP:
            break;

          case ROP.MARK_CONST: {
            const slot = readRegOperand(frame);
            const cell = cells[slot];
            if (cell) cell.state |= CONST;
            break;
          }

          case ROP.NEG: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            regs[rd] = -(regs[rs] as number);
            break;
          }

          case ROP.NOT: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            regs[rd] = !regs[rs];
            break;
          }

          case ROP.BIT_NOT: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            regs[rd] = ~(regs[rs] as number);
            break;
          }

          case ROP.TYPEOF: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const value = regs[rs];
            regs[rd] = isRegHandle(value) ? "function" : typeof value;
            break;
          }

          case ROP.VOID: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            regs[rd] = void regs[rs];
            break;
          }

          case ROP.TO_NUMERIC: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            regs[rd] = toNumeric(regs[rs]);
            break;
          }

          case ROP.TO_NUMBER: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const v = regs[rs];
            if (typeof v === "bigint" || typeof v === "symbol") {
              throw new TypeError(
                "Byteveil VM: cannot convert BigInt or Symbol to number",
              );
            }
            regs[rd] = Number(v);
            break;
          }

          case ROP.INC_NUMERIC: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const raw = regs[rs];
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            regs[rd] = typeof v === "bigint" ? v + 1n : v + 1;
            break;
          }

          case ROP.DEC_NUMERIC: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const raw = regs[rs];
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            regs[rd] = typeof v === "bigint" ? v - 1n : v - 1;
            break;
          }

          case ROP.TO_PROPERTY_KEY: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            regs[rd] = toPropertyKey(regs[rs]);
            break;
          }

          case ROP.CMP_BRANCH: {
            const kind = readRegOperand(frame);
            const a = readRegOperand(frame);
            const b = readRegOperand(frame);
            const target = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;

            const result = evaluateBinary(
              frame.functionId,
              opPc,
              kind as BinKind,
              regs[a],
              regs[b],
            );
            if (!result) frame.pc = target;
            break;
          }

          case ROP.NEW_OBJECT: {
            const rd = readRegOperand(frame);
            const obj = {};
            trackObject(obj);
            regs[rd] = obj;
            break;
          }

          case ROP.MAKE_ARRAY: {
            const rd = readRegOperand(frame);
            const start = readRegOperand(frame);
            const count = readRegOperand(frame);
            const arr = new Array<unknown>(count);

            // CreateDataProperty：数组元素不能沿原型链触发数字 setter / 只读属性。
            for (let i = 0; i < count; i++) {
              Object.defineProperty(arr, i, {
                value: regs[start + i],
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
            trackObject(arr);
            regs[rd] = arr;
            break;
          }

          case ROP.MAKE_OBJECT: {
            const rd = readRegOperand(frame);
            const start = readRegOperand(frame);
            const count = readRegOperand(frame);
            const obj: Record<PropertyKey, unknown> = {};
            for (let i = 0; i < count; i++) {
              const key = toPropertyKey(regs[start + i * 2]);
              const value = regs[start + i * 2 + 1];
              Object.defineProperty(obj, key, {
                value,
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
            trackObject(obj);
            regs[rd] = obj;
            break;
          }

          case ROP.DEFINE_DATA_PROPERTY: {
            const objReg = readRegOperand(frame);
            const keyReg = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            const obj = regs[objReg];
            if (obj === null || obj === undefined) {
              throw new TypeError("cannot define property on null/undefined");
            }
            Object.defineProperty(obj, toPropertyKey(regs[keyReg]), {
              value: regs[valueReg],
              writable: true,
              enumerable: true,
              configurable: true,
            });
            break;
          }

          case ROP.ARRAY_PUSH: {
            const arrReg = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            const arr = regs[arrReg];
            if (!Array.isArray(arr)) {
              throw new TypeError("array-push target is not an array");
            }
            const value = regs[valueReg];
            const len = arr.length;
            Object.defineProperty(arr, len, {
              value,
              writable: true,
              enumerable: true,
              configurable: true,
            });
            break;
          }

          case ROP.THROW: {
            const rvReg = readRegOperand(frame);
            throw regs[rvReg];
          }

          case ROP.HALT: {
            return undefined;
          }

          case ROP.STORE_UP: {
            const depth = readRegOperand(frame);
            const slot = readRegOperand(frame);
            const rs = readRegOperand(frame);
            storeCell(accessCell(frame, depth, slot), regs[rs], frame.strict);
            break;
          }

          case ROP.MAKE_CLOSURE: {
            frame.madeClosure = true;
            // 闭包捕获当前帧的词法环境链：整条链上的 Cell 数组都可能逃逸，
            // 不得回收复用。
            for (let e: Env | undefined = env; e !== undefined; e = e.parent) {
              escapedEnvs.add(e as object);
            }
            const rd = readRegOperand(frame);
            const fid = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            for (let e: Env | undefined = env; e !== undefined; e = e.parent)
              escapedEnvs.add(e as object);
            const handle = createHandle(fid, env);

            // 私有名品牌属于词法环境：嵌套普通函数 / 箭头函数都必须继承。
            if (frame.brand !== undefined) {
              handleBrands.set(handle, frame.brand);
            }

            // 箭头函数没有自己的 [[HomeObject]]，super 必须沿词法外层方法的 home 解析。
            if (((module.functions[fid]?.flags ?? 0) & 8) !== 0) {
              if (frame.homeObject !== undefined) {
                handleHomes.set(handle, frame.homeObject);
              }
              if (frame.superBox !== undefined) {
                handleSuperBoxes.set(handle, frame.superBox);
              }
              handleThisBoxes.set(handle, frame.thisBox);
            }
            regs[rd] = handle;
            break;
          }

          case ROP.GET_ITERATOR: {
            const rd = readRegOperand(frame);
            const src = readRegOperand(frame);
            regs[rd] = openIterator(regs[src]);
            break;
          }

          case ROP.ITERATOR_STEP: {
            const rd = readRegOperand(frame);
            const itReg = readRegOperand(frame);
            const iterator = regs[itReg];
            const next = Reflect.get(Object(iterator), "next");
            const result = Reflect.apply(next, iterator, []);

            // IteratorStep 要求 next() 返回对象，原始值会在后续取 done 时静默装箱。
            if (
              result === null ||
              (typeof result !== "object" && typeof result !== "function")
            ) {
              throw new TypeError("Iterator result is not an object");
            }
            regs[rd] = result;
            break;
          }

          case ROP.ITERATOR_OPEN: {
            const rd = readRegOperand(frame);
            const src = readRegOperand(frame);
            regs[rd] = openIterator(regs[src]);
            break;
          }

          case ROP.ITERATOR_NEXT: {
            const rdVal = readRegOperand(frame);
            const rdDone = readRegOperand(frame);
            const iterReg = readRegOperand(frame);
            const nextReg = readRegOperand(frame);
            const iterator = regs[iterReg];
            const next = regs[nextReg];

            const result = Reflect.apply(
              next as (...a: unknown[]) => unknown,
              iterator,
              [],
            );
            if (
              result === null ||
              (typeof result !== "object" && typeof result !== "function")
            ) {
              throw new TypeError("Iterator result is not an object");
            }
            if (Reflect.get(result, "done")) {
              regs[rdVal] = undefined;
              regs[rdDone] = true;
            } else {
              regs[rdVal] = Reflect.get(result, "value");
              regs[rdDone] = false;
            }
            break;
          }

          case ROP.ITERATOR_CLOSE: {
            const itReg = readRegOperand(frame);
            closeIterator(regs[itReg], false);
            break;
          }

          case ROP.ITERATOR_CLOSE_THROW: {
            const itReg = readRegOperand(frame);

            // return 完成（生成器 .return）时关闭错误必须传播；throw 完成才吞掉。
            closeIterator(
              regs[itReg],
              !(frame.handlerCompletion instanceof ReturnSignal),
            );
            break;
          }

          case ROP.DEFINE_FIELD: {
            const objReg = readRegOperand(frame);
            const keyReg = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            Object.defineProperty(
              Object(regs[objReg]),
              toPropertyKey(regs[keyReg]),
              {
                value: regs[valueReg],
                writable: true,
                enumerable: true,
                configurable: true,
              },
            );
            break;
          }

          case ROP.MAKE_METHOD: {
            const rd = readRegOperand(frame);
            const fid = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const homeReg = readRegOperand(frame);
            const home = regs[homeReg];
            for (let e: Env | undefined = env; e !== undefined; e = e.parent)
              escapedEnvs.add(e as object);
            const handle = createHandle(fid, env, false);
            handleHomes.set(handle, home);
            if (isObjectLike(home) && classMeta.has(home)) {
              handleBrands.set(handle, home);
            } else if (frame.brand !== undefined) {
              handleBrands.set(handle, frame.brand);
            }
            regs[rd] = handle;
            break;
          }

          case ROP.GET_PROTO: {
            const rd = readRegOperand(frame);
            const src = readRegOperand(frame);
            const value = regs[src];
            if (value === null || value === undefined) {
              throw new TypeError("Cannot convert undefined or null to object");
            }
            regs[rd] = Object.getPrototypeOf(Object(value));
            break;
          }

          case ROP.MAKE_CLASS: {
            const rd = readRegOperand(frame);
            const cid = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const proto = regs[readRegOperand(frame)];
            regs[rd] = makeClassObject(
              proto,
              cid === 0xffff ? -1 : cid,
              undefined,
              env,
              frame.brand,
            );
            break;
          }

          case ROP.MAKE_DERIVED_CLASS: {
            const rd = readRegOperand(frame);
            const cid = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const proto = regs[readRegOperand(frame)];
            const sup = regs[readRegOperand(frame)];
            if (
              sup !== null &&
              !(
                (typeof sup === "function" && isConstructor(sup)) ||
                (isRegHandle(sup) && !nonConstructableHandles.has(sup))
              )
            ) {
              throw new TypeError(
                "Class extends value is not a constructor or null",
              );
            }
            regs[rd] = makeClassObject(
              proto,
              cid === 0xffff ? -1 : cid,
              sup,
              env,
              frame.brand,
            );
            break;
          }

          case ROP.CHECK_CONSTRUCTOR: {
            const src = readRegOperand(frame);
            const value = regs[src];
            if (
              value !== null &&
              !(
                (typeof value === "function" &&
                  !(isRegHandle(value) && nonConstructableHandles.has(value)) &&
                  isConstructor(value)) ||
                (isRegHandle(value) && !nonConstructableHandles.has(value))
              )
            ) {
              throw new TypeError(
                "Class extends value is not a constructor or null",
              );
            }
            break;
          }

          case ROP.SET_HANDLE_BRAND: {
            const fnReg = readRegOperand(frame);
            const brandReg = readRegOperand(frame);
            const fn = regs[fnReg];
            if (isObjectLike(fn)) {
              handleBrands.set(fn, regs[brandReg]);

              // 品牌变化使已有调用点缓存失效，下次命中转为未命中重新填充。
              handleEpoch++;
            }
            break;
          }

          case ROP.INIT_BRAND: {
            addBrand(frame.thisBox.value, frame.brand);
            break;
          }

          case ROP.GET_PRIV: {
            const rd = readRegOperand(frame);
            const pid = readRegOperand(frame);
            const objReg = readRegOperand(frame);
            regs[rd] = readPrivate(pid, regs[objReg], frame.brand).value;
            break;
          }

          case ROP.SET_PRIV: {
            const pid = readRegOperand(frame);
            const objReg = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            const receiver = regs[objReg];
            const found = isObjectLike(receiver)
              ? findPrivateField(pid, receiver, accessScopeOf(frame.brand))
              : undefined;
            if (found === undefined) {
              throw new TypeError(
                "Byteveil VM: cannot set private field without an instance from the declaring class",
              );
            }
            found.map.set(receiver as object, { value: regs[valueReg] });
            break;
          }

          case ROP.INIT_PRIV: {
            const pid = readRegOperand(frame);
            const objReg = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            const receiver = regs[objReg];
            if (!isObjectLike(receiver)) {
              throw new TypeError(
                "Byteveil VM: cannot add private field to non-object",
              );
            }
            if (!Object.isExtensible(receiver)) {
              throw new TypeError(
                "Byteveil VM: cannot add private field to a non-extensible object",
              );
            }
            const scope = accessScopeOf(frame.brand);
            let byPid = privateFieldsByScope.get(scope);
            if (!byPid) {
              byPid = new Map();
              privateFieldsByScope.set(scope, byPid);
            }
            let map = byPid.get(pid);
            if (!map) {
              map = new WeakMap();
              byPid.set(pid, map);
            }
            if (map.has(receiver)) {
              throw new TypeError(
                "Byteveil VM: cannot initialize private field twice",
              );
            }
            map.set(receiver, { value: regs[valueReg] });
            break;
          }

          case ROP.HAS_PRIVATE: {
            const rd = readRegOperand(frame);
            const pid = readRegOperand(frame);
            const objReg = readRegOperand(frame);
            const obj = regs[objReg];
            if (!isObjectLike(obj)) {
              throw new TypeError(
                "Byteveil VM: cannot use 'in' operator to search for private name in non-object",
              );
            }
            const accessScope = accessScopeOf(frame.brand);
            const slot = findPrivateField(pid, obj, accessScope);

            // 私有方法 / 访问器不占字段槽，品牌判定需把类句柄归一化成实例侧原型，
            // 与实例私有字段查找保持一致。
            const brandObj =
              typeof frame.brand === "function"
                ? (frame.brand as { prototype?: unknown }).prototype
                : frame.brand;
            const staticFound = findPrivateStatic(pid, accessScope);
            regs[rd] =
              staticFound !== undefined
                ? obj === staticFound.scope.staticBrand
                : slot !== undefined ||
                  (frame.brand !== undefined && hasBrand(obj, brandObj));
            break;
          }

          case ROP.BRAND_CHECK: {
            const isStatic = readRegOperand(frame) === 1;
            const receiverReg = readRegOperand(frame);
            const receiver = regs[receiverReg];

            // 实例私有成员的品牌是声明类的原型；静态私有成员的品牌是类句柄本身。
            // 与 HAS_PRIVATE 保持一致：静态帧品牌为类句柄时，实例访问需取其 prototype。
            const brand = isStatic
              ? typeof frame.brand === "function"
                ? frame.brand
                : (frame.brand as { constructor?: unknown } | undefined)
                    ?.constructor
              : typeof frame.brand === "function"
                ? (frame.brand as { prototype?: unknown }).prototype
                : frame.brand;
            if (brand !== undefined && !hasBrand(receiver, brand)) {
              throw new TypeError(
                "Byteveil VM: cannot access private member on non-instance",
              );
            }
            break;
          }

          case ROP.LOAD_HOME: {
            const rd = readRegOperand(frame);

            // GetSuperBase：homeObject 是 [[HomeObject]]，基对象每次按当前原型现算。
            const home = frame.homeObject;
            regs[rd] =
              home !== null &&
              (typeof home === "object" || typeof home === "function")
                ? Object.getPrototypeOf(home)
                : undefined;
            break;
          }

          case ROP.SUPER_CHECK_THIS: {
            if (!isSuperThisReady(frame)) {
              throw new ReferenceError(
                "Byteveil VM: super property access before super() in derived constructor",
              );
            }
            break;
          }

          case ROP.SET_CONSTRUCT_RESULT: {
            const vReg = readRegOperand(frame);
            const value = regs[vReg];
            frame.thisValue = value;
            frame.thisBox.value = value;
            frame.thisInitialized = true;
            frame.constructInstance = value;
            if (frame.superBox !== undefined) frame.superBox.initialized = true;
            if (isObjectLike(value)) addBrand(value, frame.brand);
            break;
          }

          case ROP.NEW_ARRAY: {
            const rd = readRegOperand(frame);
            const length = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const arr = new Array<unknown>(length);
            trackObject(arr);
            regs[rd] = arr;
            break;
          }

          case ROP.COPY_DATA_EXCLUDED: {
            const rd = readRegOperand(frame);
            const srcReg = readRegOperand(frame);
            const keyStart = readRegOperand(frame);
            const count = readRegOperand(frame);
            const source = regs[srcReg];
            const obj: Record<PropertyKey, unknown> = {};
            if (source !== null && source !== undefined) {
              const excluded = new Set<PropertyKey>();
              for (let i = 0; i < count; i++) {
                excluded.add(toPropertyKey(regs[keyStart + i]));
              }
              const srcObj = Object(source) as Record<PropertyKey, unknown>;

              // 按 [[OwnPropertyKeys]] 的顺序遍历，保持 Proxy ownKeys 顺序与 gopd 调用次数。
              for (const key of Reflect.ownKeys(srcObj)) {
                if (excluded.has(key)) continue;
                const desc = Object.getOwnPropertyDescriptor(srcObj, key);
                if (desc !== undefined && desc.enumerable) {
                  Object.defineProperty(obj, key, {
                    value: srcObj[key as keyof typeof srcObj],
                    writable: true,
                    enumerable: true,
                    configurable: true,
                  });
                }
              }
            }
            trackObject(obj);
            regs[rd] = obj;
            break;
          }

          case ROP.FOR_IN_KEYS: {
            const rd = readRegOperand(frame);
            const srcReg = readRegOperand(frame);
            const source = regs[srcReg];
            const keys: string[] = [];
            if (source !== null && source !== undefined) {
              for (const key in Object(source)) keys.push(key);
            }
            regs[rd] = keys;
            break;
          }

          case ROP.USING: {
            const rd = readRegOperand(frame);
            const resReg = readRegOperand(frame);
            const isAsync = readRegOperand(frame) === 1;
            const res = regs[resReg];
            if (res === null || res === undefined) {
              regs[rd] = null;
              break;
            }
            if (!isObjectLike(res)) {
              throw new TypeError(
                "Byteveil VM: resource must be an object or null/undefined",
              );
            }
            const record = res as Record<PropertyKey, unknown>;
            let dispose = isAsync
              ? record[Symbol.asyncDispose]
              : record[Symbol.dispose];
            if (isAsync && (dispose === undefined || dispose === null)) {
              dispose = record[Symbol.dispose];
            }
            if (typeof dispose !== "function" && !isRegHandle(dispose)) {
              throw new TypeError(
                "Byteveil VM: resource has no " +
                  (isAsync ? "Symbol.asyncDispose" : "Symbol.dispose") +
                  " method",
              );
            }
            regs[rd] = dispose;
            break;
          }

          case ROP.DISPOSE: {
            const resReg = readRegOperand(frame);
            const methodReg = readRegOperand(frame);
            const isAsync = readRegOperand(frame) === 1;
            const receiver = regs[resReg];
            const dispose = regs[methodReg];
            if (dispose === undefined) break;
            if (dispose === null) {
              if (isAsync) {
                yield { kind: "await", value: undefined } as Suspension;
              }
              break;
            }

            const pushDisposeError = (error: unknown): void => {
              if (frame.disposeErrors === undefined) frame.disposeErrors = [];

              // 释放错误列表用 CreateDataProperty 追加，避免原型上的数字 setter。
              Object.defineProperty(
                frame.disposeErrors,
                frame.disposeErrors.length,
                {
                  value: error,
                  writable: true,
                  enumerable: true,
                  configurable: true,
                },
              );
            };
            if (isAsync) {
              let result: unknown;
              try {
                result = callValue(dispose, receiver, []);
              } catch (error) {
                pushDisposeError(error);
                break;
              }
              try {
                yield { kind: "await", value: result } as Suspension;
              } catch (error) {
                pushDisposeError(error);
              }
              break;
            }
            try {
              callValue(dispose, receiver, []);
            } catch (error) {
              pushDisposeError(error);
            }
            break;
          }

          case ROP.REFRESH_BINDING: {
            const slot = readRegOperand(frame);
            const old = cells[slot];
            const oldCells = cells;
            const newCells = createBareArray<Cell>(oldCells.length);
            for (let i = 0; i < oldCells.length; i++)
              newCells[i] = oldCells[i]!;
            newCells[slot] = {
              value: old?.value,
              state: old?.state ?? 0,
            };

            // 换新环境对象：此前创建的闭包仍指向旧 Env，各自保留本轮的值。
            env = { cells: newCells, parent: env.parent };
            cells = newCells;
            frame.env = env;
            break;
          }

          case ROP.LOAD_LOCAL_OPTIONAL: {
            const rd = readRegOperand(frame);
            const slot = readRegOperand(frame);
            const cell = cells[slot];
            regs[rd] =
              cell !== undefined && (cell.state & INIT) !== 0
                ? cell.value
                : undefined;
            break;
          }

          case ROP.PROLOGUE_END: {
            yield { kind: "prologue" } as Suspension;
            break;
          }

          case ROP.AWAIT: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const resumed = yield {
              kind: "await",
              value: regs[rs],
            } as Suspension;
            if (resumed instanceof ReturnSignal) throw resumed;
            regs[rd] = resumed;
            break;
          }

          case ROP.YIELD: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const sent = yield {
              kind: "yield",
              value: regs[rs],
            } as Suspension;
            if (sent instanceof ReturnSignal) throw sent;
            regs[rd] = sent;
            break;
          }

          case ROP.YIELD_DELEGATE: {
            const rd = readRegOperand(frame);
            const rs = readRegOperand(frame);
            const iterable = regs[rs];
            const flags = module.functions[frame.functionId]?.flags ?? 0;
            const asyncGen = (flags & 5) === 5;
            let method: unknown;
            let usedAsyncIterator = false;
            if (asyncGen) {
              const asyncMethod = Reflect.get(
                Object(iterable),
                Symbol.asyncIterator,
              );
              if (asyncMethod === undefined || asyncMethod === null) {
                method = Reflect.get(Object(iterable), Symbol.iterator);
              } else {
                method = asyncMethod;
                usedAsyncIterator = true;
              }
            } else {
              method = Reflect.get(Object(iterable), Symbol.iterator);
            }
            if (typeof method !== "function") {
              throw new TypeError("Byteveil VM: value is not iterable");
            }
            const iterator = Reflect.apply(method, iterable, []);
            if (
              iterator === null ||
              (typeof iterator !== "object" && typeof iterator !== "function")
            ) {
              throw new TypeError("Byteveil VM: iterator must be an object");
            }
            const nextMethod = Reflect.get(Object(iterator), "next");
            let arg: unknown = undefined;
            let mode: "next" | "throw" | "return" = "next";
            for (;;) {
              let result: unknown;
              if (mode === "throw") {
                const throwMethod = Reflect.get(Object(iterator), "throw");
                if (throwMethod === undefined || throwMethod === null) {
                  const returnMethod = Reflect.get(Object(iterator), "return");
                  if (typeof returnMethod === "function") {
                    // IteratorClose 抛错时按规范传播该异常，而不是被 TypeError 取代。
                    Reflect.apply(returnMethod, iterator, []);
                  }
                  throw new TypeError(
                    "Byteveil VM: yield* does not support throw",
                  );
                }
                if (typeof throwMethod !== "function") {
                  throw new TypeError(
                    "Byteveil VM: iterator throw is not callable",
                  );
                }
                result = Reflect.apply(throwMethod, iterator, [arg]);
              } else if (mode === "return") {
                const returnMethod = Reflect.get(Object(iterator), "return");
                if (returnMethod === undefined || returnMethod === null) {
                  // 内层没有 return：直接以收到的值完成外层 yield*。
                  throw new ReturnSignal(arg);
                }
                if (typeof returnMethod !== "function") {
                  throw new TypeError(
                    "Byteveil VM: iterator return is not callable",
                  );
                }
                result = Reflect.apply(returnMethod, iterator, [arg]);
              } else {
                if (typeof nextMethod !== "function") {
                  throw new TypeError(
                    "Byteveil VM: iterator next is not callable",
                  );
                }
                result = Reflect.apply(nextMethod, iterator, [arg]);
              }
              if (asyncGen) {
                const awaited = yield {
                  kind: "await",
                  value: result,
                } as Suspension;
                if (awaited instanceof ReturnSignal) {
                  arg = awaited.value;
                  mode = "return";
                  continue;
                }
                result = awaited;
              }
              if (
                result === null ||
                (typeof result !== "object" && typeof result !== "function")
              ) {
                throw new TypeError(
                  "Byteveil VM: iterator result is not an object",
                );
              }
              if (Reflect.get(result, "done")) {
                const value = Reflect.get(result, "value");
                if (mode === "return") throw new ReturnSignal(value);
                regs[rd] = value;
                break;
              }

              // 同步委托直接返回内层结果对象，不能提前读取其 `value`
              // （规范要求 done 为 false 时 `value` 不被访问）；异步委托路径
              // 仍需该值用于 await，因此仅异步生成器读取。
              const delegateValue = asyncGen
                ? Reflect.get(result, "value")
                : undefined;
              let sent: unknown;
              try {
                sent = yield {
                  kind: "yield",
                  value: delegateValue,
                  delegateResult: result,
                  delegateAwait: !usedAsyncIterator,
                } as Suspension;
              } catch (error) {
                // AsyncGeneratorYield 对产出值的 await 若拒绝，异常应逃出委托，
                // 而不是被误转交内层 iterator.throw。
                if ((frame as { __awaitRejected?: boolean }).__awaitRejected) {
                  (frame as { __awaitRejected?: boolean }).__awaitRejected =
                    false;
                  throw error;
                }

                // .throw() 注入的异常要转交内层 iterator.throw，而不是逃出委托。
                arg = error;
                mode = "throw";
                continue;
              }
              if (sent instanceof ReturnSignal) {
                if (asyncGen) {
                  const awaited = yield {
                    kind: "await",
                    value: sent.value,
                  } as Suspension;
                  if (awaited instanceof ReturnSignal) {
                    arg = awaited.value;
                  } else {
                    arg = awaited;
                  }
                } else {
                  arg = sent.value;
                }
                mode = "return";
              } else {
                arg = sent;
                mode = "next";
              }
            }
            break;
          }

          case ROP.ASYNC_FROM_SYNC: {
            const rd = readRegOperand(frame);
            const src = readRegOperand(frame);
            regs[rd] = makeAsyncFromSyncIterator(regs[src]);
            break;
          }

          case ROP.DECLARE_GLOBAL_VAR: {
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const name = module.constants[k];
            if (typeof name !== "string") {
              throw new Error("Byteveil VM: invalid global name constant");
            }
            if (globalLex.has(name)) {
              throw new SyntaxError(
                `Identifier '${name}' has already been declared`,
              );
            }
            const desc = Object.getOwnPropertyDescriptor(globals, name);
            if (desc === undefined) {
              Object.defineProperty(globals, name, {
                value: undefined,
                writable: true,
                enumerable: true,
                configurable: false,
              });
            } else if (desc.configurable) {
              Object.defineProperty(globals, name, { configurable: false });
            }
            break;
          }

          case ROP.DECLARE_GLOBAL_LEX: {
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const slot = readRegOperand(frame);
            const name = module.constants[k];
            if (typeof name !== "string") {
              throw new Error("Byteveil VM: invalid global name constant");
            }
            if (globalLex.has(name)) {
              throw new SyntaxError(
                `Identifier '${name}' has already been declared`,
              );
            }
            const desc = Object.getOwnPropertyDescriptor(globals, name);
            if (desc !== undefined && !desc.configurable) {
              throw new SyntaxError(
                `Identifier '${name}' has already been declared`,
              );
            }
            const cell = cells[slot];
            if (!cell) throw new Error("Byteveil VM: cell index out of range");
            globalLex.set(name, cell);
            break;
          }

          case ROP.SET_GLOBAL_VAR: {
            const valueReg = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const name = module.constants[k];
            if (typeof name !== "string") {
              throw new Error("Byteveil VM: invalid global name constant");
            }
            const receiver = Object.hasOwn(globals, name)
              ? globals
              : globalReceiver;

            const ok = Reflect.set(globals, name, regs[valueReg], receiver);
            if (!ok && frame.strict) {
              throw new TypeError(
                `Cannot assign to read only property '${name}' of object`,
              );
            }
            break;
          }

          case ROP.RESOLVE_GLOBAL: {
            const rd = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const name = module.constants[k];
            if (typeof name !== "string") {
              throw new Error("Byteveil VM: invalid global name constant");
            }
            regs[rd] =
              Reflect.has(globals, name) ||
              globalLex.has(name) ||
              isHostLexical(name);
            break;
          }

          case ROP.SET_GLOBAL_REF: {
            const rd = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const name = module.constants[k];
            if (typeof name !== "string") {
              throw new Error("Byteveil VM: invalid global name constant");
            }
            const value = regs[valueReg];
            if (globalLex.has(name)) {
              storeCell(globalLex.get(name), value, frame.strict);
            } else if (name in globals) {
              const receiver = Object.hasOwn(globals, name)
                ? globals
                : globalReceiver;
              const ok = Reflect.set(globals, name, value, receiver);
              if (!ok && frame.strict) {
                throw new TypeError(
                  `Cannot assign to read only property '${name}' of object`,
                );
              }
            } else if (isHostLexical(name)) {
              writeHostLexical(name, value);
            } else {
              if (frame.strict && !(name in globals)) {
                throw new ReferenceError(`Byteveil VM: ${name} is not defined`);
              }
              const receiver = Object.hasOwn(globals, name)
                ? globals
                : globalReceiver;
              const ok = Reflect.set(globals, name, value, receiver);
              if (!ok && frame.strict) {
                throw new TypeError(
                  `Cannot assign to read only property '${name}' of object`,
                );
              }
            }
            regs[rd] = value;
            break;
          }

          case ROP.TYPEOF_GLOBAL: {
            const rd = readRegOperand(frame);
            const nameReg = readRegOperand(frame);
            const name = String(regs[nameReg]);
            if (globalLex.has(name)) {
              regs[rd] = typeof loadCell(
                globalLex.get(name),
                "Byteveil VM: cell index out of range",
              ).value;
            } else if (isHostLexical(name)) {
              const lx = readHostLexical(name);
              regs[rd] = lx === LEXICAL_NOT_FOUND ? "undefined" : typeof lx;
            } else if (Reflect.has(globals, name)) {
              const receiver = Object.hasOwn(globals, name)
                ? globals
                : globalReceiver;
              regs[rd] = typeof Reflect.get(globals, name, receiver);
            } else {
              regs[rd] = "undefined";
            }
            break;
          }

          case ROP.DELETE_GLOBAL: {
            const rd = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const name = module.constants[k];
            if (typeof name !== "string") {
              throw new Error("Byteveil VM: invalid global name constant");
            }
            if (globalLex.has(name) || isHostLexical(name)) {
              regs[rd] = false;
            } else {
              regs[rd] = Reflect.deleteProperty(globals, name);
            }
            break;
          }

          case ROP.LOAD_IMPORT_META: {
            const rd = readRegOperand(frame);
            regs[rd] = importMeta;
            break;
          }

          case ROP.DYNAMIC_IMPORT: {
            const rd = readRegOperand(frame);
            const start = readRegOperand(frame);
            const argc = readRegOperand(frame);
            const specifier = String(regs[start]);
            const importOptions = argc > 1 ? regs[start + 1] : undefined;
            regs[rd] = importFn(specifier, importOptions);
            break;
          }

          case ROP.DELETE: {
            const rd = readRegOperand(frame);
            const baseReg = readRegOperand(frame);
            const keyReg = readRegOperand(frame);
            const base = regs[baseReg];
            if (base === null || base === undefined) {
              throw new TypeError(`Cannot convert undefined or null to object`);
            }
            const deleteKey = toPropertyKey(regs[keyReg]);
            const deleted = Reflect.deleteProperty(Object(base), deleteKey);
            // 删除会使该接收者上的读缓存失效，避免后续读取返回已删除的值。
            if (
              base !== null &&
              typeof base === "object" &&
              base !== undefined
            ) {
              const delSite = feedback.propertySiteAt(frame.functionId, opPc);
              if (
                delSite.cache !== undefined &&
                delSite.cache.receiver === base &&
                delSite.cache.key === deleteKey
              ) {
                delSite.cache = undefined;
              }
            }
            if (!deleted && frame.strict) {
              throw new TypeError(
                `Cannot delete property '${String(deleteKey)}' of object`,
              );
            }
            regs[rd] = deleted;
            break;
          }

          case ROP.PREPARE_REF_KEY: {
            const rd = readRegOperand(frame);
            const baseReg = readRegOperand(frame);
            const keyReg = readRegOperand(frame);
            const base = regs[baseReg];
            if (base === null || base === undefined) {
              throw new TypeError(`Cannot read properties of ${String(base)}`);
            }
            regs[rd] = toPropertyKey(regs[keyReg]);
            break;
          }

          case ROP.SET_FUNCTION_NAME: {
            const fnReg = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const name = module.constants[k];
            const target = regs[fnReg];
            if (
              (typeof target === "object" || typeof target === "function") &&
              target !== null
            ) {
              const current = (target as { name?: unknown }).name;
              if (typeof current !== "string" || current.length === 0) {
                Object.defineProperty(target, "name", {
                  value: name,
                  writable: false,
                  enumerable: false,
                  configurable: true,
                });
              }
            }
            break;
          }

          case ROP.LOAD_ARGUMENTS: {
            const rd = readRegOperand(frame);
            const fn = frame.fn;
            const argv = frame.argv;
            const strict = (fn.flags & 2) !== 0;
            const mappedArgs = (fn.flags & 64) !== 0;
            let mappedCells: unknown;
            if (mappedArgs) {
              const count = Math.min(fn.paramCount, argv.length);
              const mappedCellArray = createBareArray<unknown>(count);
              for (let i = 0; i < count; i++) mappedCellArray[i] = cells[i];
              mappedCells = mappedCellArray;
            }
            regs[rd] = makeArgumentsObject(
              argv,
              strict,
              mappedCells as never,
              frame.callee,
            );
            break;
          }

          case ROP.REST: {
            const rd = readRegOperand(frame);
            const start = readRegOperand(frame);
            const count = Math.max(0, frame.argv.length - start);
            const rest = new Array<unknown>(count);
            for (let i = 0; i < count; i++) {
              Object.defineProperty(rest, i, {
                value: frame.argv[start + i],
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
            regs[rd] = rest;
            break;
          }

          case ROP.LOAD_NEW_TARGET: {
            const rd = readRegOperand(frame);
            regs[rd] = frame.newTarget;
            break;
          }

          case ROP.SUPER_GET: {
            const rd = readRegOperand(frame);
            const homeReg = readRegOperand(frame);
            const keyReg = readRegOperand(frame);
            const home = regs[homeReg];
            if (home === null || home === undefined) {
              throw new TypeError(
                "Byteveil VM: cannot read super property of null",
              );
            }
            if (!isSuperThisReady(frame)) {
              throw new ReferenceError(
                "Byteveil VM: super property access before super() in derived constructor",
              );
            }
            regs[rd] = Reflect.get(
              Object(home),
              regs[keyReg] as PropertyKey,
              frame.thisBox.value,
            );
            break;
          }

          case ROP.SUPER_SET: {
            const homeReg = readRegOperand(frame);
            const keyReg = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            if (!isSuperThisReady(frame)) {
              throw new ReferenceError(
                "Byteveil VM: super property access before super() in derived constructor",
              );
            }
            const home = regs[homeReg];
            if (home === null || home === undefined) {
              throw new TypeError(
                "Byteveil VM: cannot set super property on null",
              );
            }
            const propKey = toPropertyKey(regs[keyReg]);

            const ok = Reflect.set(
              Object(home),
              propKey,
              regs[valueReg],
              frame.thisBox.value,
            );
            if (!ok && frame.strict) {
              throw new TypeError(
                "Cannot assign to read only property " +
                  String(propKey) +
                  " of " +
                  typeof home,
              );
            }
            break;
          }

          case ROP.MAKE_ACCESSOR: {
            const rd = readRegOperand(frame);
            const fid = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const homeReg = readRegOperand(frame);
            const home = regs[homeReg];
            for (let e: Env | undefined = env; e !== undefined; e = e.parent)
              escapedEnvs.add(e as object);
            const handle = createHandle(fid, env, false);
            handleHomes.set(handle, home);
            if (isObjectLike(home) && classMeta.has(home)) {
              handleBrands.set(handle, home);
            } else if (frame.brand !== undefined) {
              handleBrands.set(handle, frame.brand);
            }
            regs[rd] = handle;
            break;
          }

          case ROP.LOAD_DYNAMIC_HOME: {
            const rd = readRegOperand(frame);
            regs[rd] = DYNAMIC_HOME;
            break;
          }

          case ROP.GET_PRIV_STATIC: {
            const rd = readRegOperand(frame);
            const pid = readRegOperand(frame);
            const objReg = readRegOperand(frame);
            const receiver = regs[objReg];
            const accessScope = accessScopeOf(frame.brand);
            const found = findPrivateStatic(pid, accessScope);
            if (found === undefined) {
              throw new TypeError(
                "Byteveil VM: cannot read private static field without the declaring class",
              );
            }

            // 接收者必须是声明该私有静态成员的类句柄，嵌套类访问也不例外。
            if (
              found.scope.staticBrand !== undefined &&
              receiver !== found.scope.staticBrand
            ) {
              throw new TypeError(
                "Byteveil VM: cannot read private static field without the declaring class",
              );
            }
            regs[rd] = found.map.get(pid);
            break;
          }

          case ROP.SET_PRIV_STATIC: {
            const pid = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            const accessScope = accessScopeOf(frame.brand);
            const found = findPrivateStatic(pid, accessScope);
            const owner =
              found?.scope.staticBrand ??
              (isObjectLike(frame.thisBox.value)
                ? frame.thisBox.value
                : frame.brand);
            if (
              found !== undefined &&
              found.scope === accessScope &&
              found.scope.staticBrand !== undefined &&
              frame.thisBox.value !== found.scope.staticBrand
            ) {
              throw new TypeError(
                "Byteveil VM: cannot set private static field without the declaring class",
              );
            }
            if (isObjectLike(owner) && !Object.isExtensible(owner)) {
              throw new TypeError(
                "Byteveil VM: cannot add private field to a non-extensible object",
              );
            }
            let map = found?.map;
            if (map === undefined) {
              map = privateStaticByScope.get(accessScope);
              if (!map) {
                map = new Map();
                privateStaticByScope.set(accessScope, map);
              }
            }
            map.set(pid, regs[valueReg]);
            break;
          }

          case ROP.INIT_PRIV_STATIC: {
            const pid = readRegOperand(frame);
            const ownerReg = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            const owner = regs[ownerReg];
            if (isObjectLike(owner) && !Object.isExtensible(owner)) {
              throw new TypeError(
                "Byteveil VM: cannot add private field to a non-extensible object",
              );
            }
            const scope = scopeOfBrand(owner) ?? accessScopeOf(frame.brand);
            if (scope.staticBrand === undefined && isObjectLike(owner)) {
              scope.staticBrand = owner;
            }
            let map = privateStaticByScope.get(scope);
            if (!map) {
              map = new Map();
              privateStaticByScope.set(scope, map);
            }
            map.set(pid, regs[valueReg]);
            break;
          }

          case ROP.INIT_FN_NAME: {
            const slot = readRegOperand(frame);
            const cell = cells[slot];
            if (!cell) throw new Error("Byteveil VM: cell index out of range");
            cell.value = frame.callee;
            cell.state |= INIT | FN_NAME;
            break;
          }

          case ROP.LOAD_TEMPLATE_CACHE: {
            const rd = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            regs[rd] = templateCache.get(
              module.constants[k] as unknown as number,
            );
            break;
          }

          case ROP.STORE_TEMPLATE_CACHE: {
            const src = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            templateCache.set(
              module.constants[k] as unknown as number,
              regs[src],
            );
            break;
          }

          case ROP.MAKE_TEMPLATE_OBJECT: {
            const rd = readRegOperand(frame);
            const cookedReg = readRegOperand(frame);
            const rawReg = readRegOperand(frame);
            const raw = regs[rawReg];
            const cooked = regs[cookedReg] as object;
            Object.freeze(raw);
            Object.defineProperty(cooked, "raw", {
              value: raw,
              writable: false,
              enumerable: false,
              configurable: false,
            });
            Object.freeze(cooked);
            regs[rd] = cooked;
            break;
          }

          case ROP.SET_PROTO_LITERAL: {
            const objReg = readRegOperand(frame);
            const valueReg = readRegOperand(frame);
            const pv = regs[valueReg];
            if (
              pv === null ||
              typeof pv === "object" ||
              typeof pv === "function"
            ) {
              Object.setPrototypeOf(Object(regs[objReg]), pv);
            }
            break;
          }

          case ROP.SUPER_CONSTRUCT_SPREAD: {
            const rd = readRegOperand(frame);
            const fnReg = readRegOperand(frame);
            const argsReg = readRegOperand(frame);
            const callee = regs[fnReg];
            const args = regs[argsReg] as unknown[];
            recordConstructFeedback(frame, opPc, callee);
            const superBindTarget = superBindTargetOf(frame);
            if (
              (typeof callee === "function" && classMeta.has(callee)) ||
              isRegHandle(callee)
            ) {
              beginConstruct(state, callee, args, rd, {
                newTarget: frame.newTarget ?? callee,
                newTargetProto: frame.newTargetProto,
                superBindTarget,
                derivedBrand: frame.brand,
              });
            } else if (typeof callee === "function") {
              const nt = (frame.newTarget ?? callee) as new (
                ...a: unknown[]
              ) => unknown;
              assertNoDynamicCodeConstruct(
                callee,
                isFunctionSubclassNewTarget(frame.newTarget ?? callee),
              );

              const constructed = Reflect.construct(
                callee as new (...a: unknown[]) => unknown,
                args,
                nt,
              );
              if (superBindTarget !== undefined) {
                applySuperBind(superBindTarget, constructed);
              }
              regs[rd] = constructed;
            } else {
              throw new TypeError(`${String(callee)} is not a constructor`);
            }
            break;
          }

          case ROP.ACCUM_PROP_CONST:
          case ROP.ACCUM_PROP_LOCAL: {
            const isConst = op === ROP.ACCUM_PROP_CONST;
            const kind = readRegOperand(frame) as BinKind;
            const targetSlot = readRegOperand(frame);
            const keyIdx = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            let value: unknown;
            if (isConst) {
              const valueIdx = code[frame.pc]! | (code[frame.pc + 1]! << 8);
              frame.pc += 2;
              value = module.constants[valueIdx];
            }
            const targetCell = cells[targetSlot];
            if (!targetCell || (targetCell.state & INIT) === 0) {
              throw new ReferenceError(
                "Byteveil VM: cannot access binding before initialization",
              );
            }
            if (!isConst) {
              const sourceSlot = readRegOperand(frame);
              const sourceCell = cells[sourceSlot];
              if (!sourceCell || (sourceCell.state & INIT) === 0) {
                throw new ReferenceError(
                  "Byteveil VM: cannot access binding before initialization",
                );
              }
              value = sourceCell.value;
            }
            const key = module.constants[keyIdx] as unknown as PropertyKey;
            const container = targetCell.value as Record<PropertyKey, unknown>;

            const next = evaluateBinary(
              frame.functionId,
              opPc,
              kind,
              container[key],
              value,
            );
            if ((targetCell.state & CONST) !== 0) {
              throw new TypeError("Assignment to constant variable");
            }
            if ((targetCell.state & FN_NAME) !== 0) {
              if (frame.strict) {
                throw new TypeError("Assignment to constant variable");
              }
              break;
            }
            if (
              (targetCell.state & TDZ) !== 0 &&
              (targetCell.state & INIT) === 0
            ) {
              throw new ReferenceError(
                "Byteveil VM: cannot access binding before initialization",
              );
            }
            container[key] = next;
            targetCell.state |= INIT;
            break;
          }

          case ROP.UPDATE_LOCAL: {
            const kind = readRegOperand(frame);
            const slot = readRegOperand(frame);
            const cell = loadCell(
              cells[slot],
              "Byteveil VM: cell index out of range",
            );
            const raw = cell.value;
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            const next =
              kind === 0
                ? typeof v === "bigint"
                  ? v + 1n
                  : v + 1
                : typeof v === "bigint"
                  ? v - 1n
                  : v - 1;
            storeCell(cell, next, frame.strict);
            break;
          }

          case ROP.ACCUM_LOCAL_INDEX_LOCAL: {
            const kind = readRegOperand(frame) as BinKind;
            const targetSlot = readRegOperand(frame);
            const baseSlot = readRegOperand(frame);
            const indexSlot = readRegOperand(frame);
            const targetCell = loadCell(
              cells[targetSlot],
              "Byteveil VM: cell index out of range",
            );
            const baseCell = loadCell(
              cells[baseSlot],
              "Byteveil VM: cell index out of range",
            );
            const indexCell = loadCell(
              cells[indexSlot],
              "Byteveil VM: cell index out of range",
            );
            const prop = readProp(
              baseCell.value,
              indexCell.value,
              readPrivateFromBrand,
            );
            const tv = targetCell.value;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof tv === "number" &&
              typeof prop === "number"
            ) {
              next = applyNumericBinary(kind, tv, prop);
            } else if (
              !recordBinaryFeedback &&
              kind === BIN_KIND.ADD &&
              isPrimitiveStringConcat(tv, prop)
            ) {
              next = (tv as string) + (prop as string);
            } else {
              next = evaluateBinary(frame.functionId, opPc, kind, tv, prop);
            }
            storeCell(targetCell, next, frame.strict);
            break;
          }

          case ROP.ACCUM_LOCAL_PROP_CONST: {
            const kind = readRegOperand(frame) as BinKind;
            const targetSlot = readRegOperand(frame);
            const baseSlot = readRegOperand(frame);
            const keyIdx = readRegOperand(frame);
            const targetCell = loadCell(
              cells[targetSlot],
              "Byteveil VM: cell index out of range",
            );
            const baseCell = loadCell(
              cells[baseSlot],
              "Byteveil VM: cell index out of range",
            );
            const key = module.constants[keyIdx];
            const prop = recordBinaryFeedback
              ? feedback.readPropertyCached(
                  frame.functionId,
                  opPc,
                  baseCell.value,
                  toPropertyKey(key),
                  true,
                  () => readProp(baseCell.value, key, readPrivateFromBrand),
                )
              : readProp(baseCell.value, key, readPrivateFromBrand);
            const tv = targetCell.value;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof tv === "number" &&
              typeof prop === "number"
            ) {
              next = applyNumericBinary(kind, tv, prop);
            } else if (
              !recordBinaryFeedback &&
              kind === BIN_KIND.ADD &&
              isPrimitiveStringConcat(tv, prop)
            ) {
              next = (tv as string) + (prop as string);
            } else {
              next = evaluateBinary(frame.functionId, opPc, kind, tv, prop);
            }
            storeCell(targetCell, next, frame.strict);
            break;
          }

          case ROP.ACCUM_LOCAL_MUL: {
            const targetSlot = readRegOperand(frame);
            const firstSlot = readRegOperand(frame);
            const secondSlot = readRegOperand(frame);
            const targetCell = loadCell(
              cells[targetSlot],
              "Byteveil VM: cell index out of range",
            );
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            const tv = targetCell.value;
            const fv = firstCell.value;
            const sv = secondCell.value;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              typeof tv === "number" &&
              typeof fv === "number" &&
              typeof sv === "number"
            ) {
              next = tv + fv * sv;
            } else {
              const product = evaluateBinary(
                frame.functionId,
                opPc + 1,
                BIN_KIND.MUL,
                fv,
                sv,
              );
              next = evaluateBinary(
                frame.functionId,
                opPc,
                BIN_KIND.ADD,
                tv,
                product,
              );
            }
            storeCell(targetCell, next, frame.strict);
            break;
          }

          case ROP.CMP_LOCAL_PROP_CONST: {
            const kind = readRegOperand(frame) as BinKind;
            const firstSlot = readRegOperand(frame);
            const objectSlot = readRegOperand(frame);
            const k = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const target = code[frame.pc]! | (code[frame.pc + 1]! << 8);
            frame.pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const objectCell = loadCell(
              cells[objectSlot],
              "Byteveil VM: cell index out of range",
            );
            const key = module.constants[k];
            const prop = readProp(objectCell.value, key, readPrivateFromBrand);
            const a = firstCell.value;
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof a === "number" &&
              typeof prop === "number"
            ) {
              cond = applyNumericBinary(kind, a, prop);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, a, prop);
            }
            if (!cond) frame.pc = target;
            break;
          }

          default:
            throw new Error(`Byteveil VM: invalid opcode ${op}`);
        }
      } catch (thrown) {
        const dispatched = routeThrow(state, thrown, opPc, frame);
        if (!dispatched.handled) throw dispatched.thrown;
      }
    }
  };

  /**
   * 冷指令分派：类 / 私有字段 / 全局声明 / super 等低频且代码量大的指令单独成函数，
   * 避免巨型 switch 拖累主循环（热路径）的编译优化与寄存器分配。
   * 返回更新后的 pc；异常同步 frame.pc 后原样上抛，交由主循环统一路由。
   */
  const runColdOpsSync = (
    state: ExecState,
    frame: Frame,
    op: number,
    pc: number,
    opPc: number,
  ): number => {
    const code = frame.code;
    const regs = frame.regs;
    let env: Env = frame.env;
    let cells: Cell[] = env.cells;
    try {
      switch (op) {
        case ROP.DEFINE_FIELD: {
          const objReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const keyReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          Object.defineProperty(
            Object(regs[objReg]),
            toPropertyKey(regs[keyReg]),
            {
              value: regs[valueReg],
              writable: true,
              enumerable: true,
              configurable: true,
            },
          );
          break;
        }

        case ROP.MAKE_METHOD: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const fid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const homeReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const home = regs[homeReg];
          for (let e: Env | undefined = env; e !== undefined; e = e.parent)
            escapedEnvs.add(e as object);
          const handle = createHandle(fid, env, false);
          handleHomes.set(handle, home);
          if (isObjectLike(home) && classMeta.has(home)) {
            handleBrands.set(handle, home);
          } else if (frame.brand !== undefined) {
            handleBrands.set(handle, frame.brand);
          }
          regs[rd] = handle;
          break;
        }

        case ROP.GET_PROTO: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const src = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const value = regs[src];
          if (value === null || value === undefined) {
            throw new TypeError("Cannot convert undefined or null to object");
          }
          regs[rd] = Object.getPrototypeOf(Object(value));
          break;
        }

        case ROP.MAKE_CLASS: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const cid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const protoReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const proto = regs[protoReg];
          regs[rd] = makeClassObject(
            proto,
            cid === 0xffff ? -1 : cid,
            undefined,
            env,
            frame.brand,
          );
          break;
        }

        case ROP.MAKE_DERIVED_CLASS: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const cid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const protoReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const proto = regs[protoReg];
          const supReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const sup = regs[supReg];
          if (
            sup !== null &&
            !(
              (typeof sup === "function" && isConstructor(sup)) ||
              (isRegHandle(sup) && !nonConstructableHandles.has(sup))
            )
          ) {
            throw new TypeError(
              "Class extends value is not a constructor or null",
            );
          }
          regs[rd] = makeClassObject(
            proto,
            cid === 0xffff ? -1 : cid,
            sup,
            env,
            frame.brand,
          );
          break;
        }

        case ROP.CHECK_CONSTRUCTOR: {
          const src = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const value = regs[src];
          if (
            value !== null &&
            !(
              (typeof value === "function" &&
                !(isRegHandle(value) && nonConstructableHandles.has(value)) &&
                isConstructor(value)) ||
              (isRegHandle(value) && !nonConstructableHandles.has(value))
            )
          ) {
            throw new TypeError(
              "Class extends value is not a constructor or null",
            );
          }
          break;
        }

        case ROP.SET_HANDLE_BRAND: {
          const fnReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const brandReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const fn = regs[fnReg];
          if (isObjectLike(fn)) {
            handleBrands.set(fn, regs[brandReg]);

            // 品牌变化使已有调用点缓存失效，下次命中转为未命中重新填充。
            handleEpoch++;
          }
          break;
        }

        case ROP.INIT_BRAND: {
          addBrand(frame.thisBox.value, frame.brand);
          break;
        }

        case ROP.GET_PRIV: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const pid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const objReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          regs[rd] = readPrivate(pid, regs[objReg], frame.brand).value;
          break;
        }

        case ROP.SET_PRIV: {
          const pid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const objReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const receiver = regs[objReg];
          const found = isObjectLike(receiver)
            ? findPrivateField(pid, receiver, accessScopeOf(frame.brand))
            : undefined;
          if (found === undefined) {
            throw new TypeError(
              "Byteveil VM: cannot set private field without an instance from the declaring class",
            );
          }
          found.map.set(receiver as object, { value: regs[valueReg] });
          break;
        }

        case ROP.INIT_PRIV: {
          const pid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const objReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const receiver = regs[objReg];
          if (!isObjectLike(receiver)) {
            throw new TypeError(
              "Byteveil VM: cannot add private field to non-object",
            );
          }
          if (!Object.isExtensible(receiver)) {
            throw new TypeError(
              "Byteveil VM: cannot add private field to a non-extensible object",
            );
          }
          const scope = accessScopeOf(frame.brand);
          let byPid = privateFieldsByScope.get(scope);
          if (!byPid) {
            byPid = new Map();
            privateFieldsByScope.set(scope, byPid);
          }
          let map = byPid.get(pid);
          if (!map) {
            map = new WeakMap();
            byPid.set(pid, map);
          }
          if (map.has(receiver)) {
            throw new TypeError(
              "Byteveil VM: cannot initialize private field twice",
            );
          }
          map.set(receiver, { value: regs[valueReg] });
          break;
        }

        case ROP.HAS_PRIVATE: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const pid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const objReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const obj = regs[objReg];
          if (!isObjectLike(obj)) {
            throw new TypeError(
              "Byteveil VM: cannot use 'in' operator to search for private name in non-object",
            );
          }
          const accessScope = accessScopeOf(frame.brand);
          const slot = findPrivateField(pid, obj, accessScope);

          // 私有方法 / 访问器不占字段槽，品牌判定需把类句柄归一化成实例侧原型，
          // 与实例私有字段查找保持一致。
          const brandObj =
            typeof frame.brand === "function"
              ? (frame.brand as { prototype?: unknown }).prototype
              : frame.brand;
          const staticFound = findPrivateStatic(pid, accessScope);
          regs[rd] =
            staticFound !== undefined
              ? obj === staticFound.scope.staticBrand
              : slot !== undefined ||
                (frame.brand !== undefined && hasBrand(obj, brandObj));
          break;
        }

        case ROP.BRAND_CHECK: {
          const isStatic = (code[pc]! | (code[pc + 1]! << 8)) === 1;
          pc += 2;
          const receiverReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const receiver = regs[receiverReg];

          // 实例私有成员的品牌是声明类的原型；静态私有成员的品牌是类句柄本身。
          // 与 HAS_PRIVATE 保持一致：静态帧品牌为类句柄时，实例访问需取其 prototype。
          const brand = isStatic
            ? typeof frame.brand === "function"
              ? frame.brand
              : (frame.brand as { constructor?: unknown } | undefined)
                  ?.constructor
            : typeof frame.brand === "function"
              ? (frame.brand as { prototype?: unknown }).prototype
              : frame.brand;
          if (brand !== undefined && !hasBrand(receiver, brand)) {
            throw new TypeError(
              "Byteveil VM: cannot access private member on non-instance",
            );
          }
          break;
        }

        case ROP.LOAD_HOME: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;

          // GetSuperBase：homeObject 是 [[HomeObject]]，基对象每次按当前原型现算。
          const home = frame.homeObject;
          regs[rd] =
            home !== null &&
            (typeof home === "object" || typeof home === "function")
              ? Object.getPrototypeOf(home)
              : undefined;
          break;
        }

        case ROP.SUPER_CHECK_THIS: {
          if (!isSuperThisReady(frame)) {
            throw new ReferenceError(
              "Byteveil VM: super property access before super() in derived constructor",
            );
          }
          break;
        }

        case ROP.SET_CONSTRUCT_RESULT: {
          const vReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const value = regs[vReg];
          frame.thisValue = value;
          frame.thisBox.value = value;
          frame.thisInitialized = true;
          frame.constructInstance = value;
          if (frame.superBox !== undefined) frame.superBox.initialized = true;
          if (isObjectLike(value)) addBrand(value, frame.brand);
          break;
        }

        case ROP.NEW_ARRAY: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const length = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const arr = new Array<unknown>(length);
          trackObject(arr);
          regs[rd] = arr;
          break;
        }

        case ROP.COPY_DATA_EXCLUDED: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const srcReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const keyStart = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const count = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const source = regs[srcReg];
          const obj: Record<PropertyKey, unknown> = {};
          if (source !== null && source !== undefined) {
            const excluded = new Set<PropertyKey>();
            for (let i = 0; i < count; i++) {
              excluded.add(toPropertyKey(regs[keyStart + i]));
            }
            const srcObj = Object(source) as Record<PropertyKey, unknown>;

            // 按 [[OwnPropertyKeys]] 的顺序遍历，保持 Proxy ownKeys 顺序与 gopd 调用次数。
            for (const key of Reflect.ownKeys(srcObj)) {
              if (excluded.has(key)) continue;
              const desc = Object.getOwnPropertyDescriptor(srcObj, key);
              if (desc !== undefined && desc.enumerable) {
                Object.defineProperty(obj, key, {
                  value: srcObj[key as keyof typeof srcObj],
                  writable: true,
                  enumerable: true,
                  configurable: true,
                });
              }
            }
          }
          trackObject(obj);
          regs[rd] = obj;
          break;
        }

        case ROP.FOR_IN_KEYS: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const srcReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const source = regs[srcReg];
          const keys: string[] = [];
          if (source !== null && source !== undefined) {
            for (const key in Object(source)) keys.push(key);
          }
          regs[rd] = keys;
          break;
        }

        case ROP.USING: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const resReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const isAsync = (code[pc]! | (code[pc + 1]! << 8)) === 1;
          pc += 2;
          const res = regs[resReg];
          if (res === null || res === undefined) {
            regs[rd] = null;
            break;
          }
          if (!isObjectLike(res)) {
            throw new TypeError(
              "Byteveil VM: resource must be an object or null/undefined",
            );
          }
          const record = res as Record<PropertyKey, unknown>;
          let dispose = isAsync
            ? record[Symbol.asyncDispose]
            : record[Symbol.dispose];
          if (isAsync && (dispose === undefined || dispose === null)) {
            dispose = record[Symbol.dispose];
          }
          if (typeof dispose !== "function" && !isRegHandle(dispose)) {
            throw new TypeError(
              "Byteveil VM: resource has no " +
                (isAsync ? "Symbol.asyncDispose" : "Symbol.dispose") +
                " method",
            );
          }
          regs[rd] = dispose;
          break;
        }

        case ROP.DISPOSE: {
          const resReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const methodReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          pc += 2; // isAsync flag, ignored in sync
          const receiver = regs[resReg];
          const dispose = regs[methodReg];
          if (dispose === undefined) break;
          if (dispose === null) break;

          const pushDisposeError = (error: unknown): void => {
            if (frame.disposeErrors === undefined) frame.disposeErrors = [];

            Object.defineProperty(
              frame.disposeErrors,
              frame.disposeErrors.length,
              {
                value: error,
                writable: true,
                enumerable: true,
                configurable: true,
              },
            );
          };
          try {
            callValue(dispose, receiver, []);
          } catch (error) {
            pushDisposeError(error);
          }
          break;
        }

        case ROP.CHECK_DISPOSE_ERROR: {
          const errors = frame.disposeErrors;
          if (errors !== undefined && errors.length > 0) {
            frame.disposeErrors = undefined;
            throw foldDisposeErrors(undefined, errors);
          }
          break;
        }

        case ROP.REFRESH_BINDING: {
          const slot = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const old = cells[slot];
          const oldCells = cells;
          const newCells = createBareArray<Cell>(oldCells.length);
          for (let i = 0; i < oldCells.length; i++) newCells[i] = oldCells[i]!;
          newCells[slot] = {
            value: old?.value,
            state: old?.state ?? 0,
          };

          // 换新环境对象：此前创建的闭包仍指向旧 Env，各自保留本轮的值。
          env = { cells: newCells, parent: env.parent };
          cells = newCells;
          frame.env = env;
          break;
        }

        case ROP.LOAD_LOCAL_OPTIONAL: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const slot = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const cell = cells[slot];
          regs[rd] =
            cell !== undefined && (cell.state & INIT) !== 0
              ? cell.value
              : undefined;
          break;
        }

        case ROP.DECLARE_GLOBAL_VAR: {
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const name = module.constants[k];
          if (typeof name !== "string") {
            throw new Error("Byteveil VM: invalid global name constant");
          }
          if (globalLex.has(name)) {
            throw new SyntaxError(
              `Identifier '${name}' has already been declared`,
            );
          }
          const desc = Object.getOwnPropertyDescriptor(globals, name);
          if (desc === undefined) {
            Object.defineProperty(globals, name, {
              value: undefined,
              writable: true,
              enumerable: true,
              configurable: false,
            });
          } else if (desc.configurable) {
            Object.defineProperty(globals, name, { configurable: false });
          }
          break;
        }

        case ROP.DECLARE_GLOBAL_LEX: {
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const slot = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const name = module.constants[k];
          if (typeof name !== "string") {
            throw new Error("Byteveil VM: invalid global name constant");
          }
          if (globalLex.has(name)) {
            throw new SyntaxError(
              `Identifier '${name}' has already been declared`,
            );
          }
          const desc = Object.getOwnPropertyDescriptor(globals, name);
          if (desc !== undefined && !desc.configurable) {
            throw new SyntaxError(
              `Identifier '${name}' has already been declared`,
            );
          }
          const cell = cells[slot];
          if (!cell) throw new Error("Byteveil VM: cell index out of range");
          globalLex.set(name, cell);
          break;
        }

        case ROP.SET_GLOBAL_VAR: {
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const name = module.constants[k];
          if (typeof name !== "string") {
            throw new Error("Byteveil VM: invalid global name constant");
          }
          const receiver = Object.hasOwn(globals, name)
            ? globals
            : globalReceiver;

          const ok = Reflect.set(globals, name, regs[valueReg], receiver);
          if (!ok && frame.strict) {
            throw new TypeError(
              `Cannot assign to read only property '${name}' of object`,
            );
          }
          break;
        }

        case ROP.RESOLVE_GLOBAL: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const name = module.constants[k];
          if (typeof name !== "string") {
            throw new Error("Byteveil VM: invalid global name constant");
          }
          regs[rd] =
            Reflect.has(globals, name) ||
            globalLex.has(name) ||
            isHostLexical(name);
          break;
        }

        case ROP.SET_GLOBAL_REF: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const name = module.constants[k];
          if (typeof name !== "string") {
            throw new Error("Byteveil VM: invalid global name constant");
          }
          const value = regs[valueReg];
          if (globalLex.has(name)) {
            storeCell(globalLex.get(name), value, frame.strict);
          } else if (name in globals) {
            const receiver = Object.hasOwn(globals, name)
              ? globals
              : globalReceiver;
            const ok = Reflect.set(globals, name, value, receiver);
            if (!ok && frame.strict) {
              throw new TypeError(
                `Cannot assign to read only property '${name}' of object`,
              );
            }
          } else if (isHostLexical(name)) {
            writeHostLexical(name, value);
          } else {
            if (frame.strict && !(name in globals)) {
              throw new ReferenceError(`Byteveil VM: ${name} is not defined`);
            }
            const receiver = Object.hasOwn(globals, name)
              ? globals
              : globalReceiver;
            const ok = Reflect.set(globals, name, value, receiver);
            if (!ok && frame.strict) {
              throw new TypeError(
                `Cannot assign to read only property '${name}' of object`,
              );
            }
          }
          regs[rd] = value;
          break;
        }

        case ROP.TYPEOF_GLOBAL: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const nameReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const name = String(regs[nameReg]);
          if (globalLex.has(name)) {
            regs[rd] = typeof loadCell(
              globalLex.get(name),
              "Byteveil VM: cell index out of range",
            ).value;
          } else if (isHostLexical(name)) {
            const lx = readHostLexical(name);
            regs[rd] = lx === LEXICAL_NOT_FOUND ? "undefined" : typeof lx;
          } else if (Reflect.has(globals, name)) {
            const receiver = Object.hasOwn(globals, name)
              ? globals
              : globalReceiver;
            regs[rd] = typeof Reflect.get(globals, name, receiver);
          } else {
            regs[rd] = "undefined";
          }
          break;
        }

        case ROP.DELETE_GLOBAL: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const name = module.constants[k];
          if (typeof name !== "string") {
            throw new Error("Byteveil VM: invalid global name constant");
          }
          if (globalLex.has(name) || isHostLexical(name)) {
            regs[rd] = false;
          } else {
            regs[rd] = Reflect.deleteProperty(globals, name);
          }
          break;
        }

        case ROP.LOAD_IMPORT_META: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          regs[rd] = importMeta;
          break;
        }

        case ROP.DYNAMIC_IMPORT: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const start = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const argc = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const specifier = String(regs[start]);
          const importOptions = argc > 1 ? regs[start + 1] : undefined;
          regs[rd] = importFn(specifier, importOptions);
          break;
        }

        case ROP.DELETE: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const baseReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const keyReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const base = regs[baseReg];
          if (base === null || base === undefined) {
            throw new TypeError(`Cannot convert undefined or null to object`);
          }
          const deleteKey = toPropertyKey(regs[keyReg]);
          const deleted = Reflect.deleteProperty(Object(base), deleteKey);
          // 删除会使该接收者上的读缓存失效，避免后续读取返回已删除的值。
          if (base !== null && typeof base === "object" && base !== undefined) {
            const delSite = feedback.propertySiteAt(frame.functionId, opPc);
            if (
              delSite.cache !== undefined &&
              delSite.cache.receiver === base &&
              delSite.cache.key === deleteKey
            ) {
              delSite.cache = undefined;
            }
          }
          if (!deleted && frame.strict) {
            throw new TypeError(
              `Cannot delete property '${String(deleteKey)}' of object`,
            );
          }
          regs[rd] = deleted;
          break;
        }

        case ROP.PREPARE_REF_KEY: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const baseReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const keyReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const base = regs[baseReg];
          if (base === null || base === undefined) {
            throw new TypeError(`Cannot read properties of ${String(base)}`);
          }
          regs[rd] = toPropertyKey(regs[keyReg]);
          break;
        }

        case ROP.CONSTRUCT: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const calleeReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const argStart = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const argc = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const argv = createBareArray<unknown>(argc);
          for (let i = 0; i < argc; i++) argv[i] = regs[argStart + i];
          const callee = resolveExternalHandle(regs[calleeReg]);
          recordConstructFeedback(frame, opPc, callee);
          beginConstruct(state, callee, argv, rd);
          break;
        }

        case ROP.SUPER_CALL: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const calleeReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const thisReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const argStart = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const argc = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const passedCallee = resolveExternalHandle(regs[calleeReg]);

          // GetSuperConstructor：父构造器取自当前构造器函数的 [[Prototype]]，
          // 而非 homeObject 原型链上的 constructor（后者在原型被篡改时会偏离）。
          const derivedCtor = resolveExternalHandle(frame.callee);
          const callee =
            typeof derivedCtor === "function" && classMeta.has(derivedCtor)
              ? Object.getPrototypeOf(derivedCtor)
              : passedCallee;
          const argv = createBareArray<unknown>(argc);
          for (let i = 0; i < argc; i++) argv[i] = regs[argStart + i];
          recordConstructFeedback(frame, opPc, callee);
          const superBindTarget = superBindTargetOf(frame);
          if (
            (typeof callee === "function" && classMeta.has(callee)) ||
            isRegHandle(callee)
          ) {
            beginConstruct(state, callee, argv, rd, {
              newTarget: frame.newTarget ?? callee,
              newTargetProto:
                frame.newTargetProto ?? (frame.brand as object | undefined),
              superBindTarget,
              derivedBrand: frame.brand,
            });
          } else if (typeof callee === "function") {
            const nt = (frame.newTarget ?? callee) as new (
              ...a: unknown[]
            ) => unknown;
            assertNoDynamicCodeConstruct(
              callee,
              isFunctionSubclassNewTarget(frame.newTarget ?? callee),
            );

            const constructed = Reflect.construct(
              callee as new (...a: unknown[]) => unknown,
              argv,
              nt,
            );
            if (superBindTarget !== undefined) {
              applySuperBind(superBindTarget, constructed);
            }
            regs[rd] = constructed;
          } else {
            void thisReg;
            throw new TypeError(`${String(callee)} is not a constructor`);
          }
          break;
        }

        case ROP.SET_FUNCTION_NAME: {
          const fnReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const name = module.constants[k];
          const target = regs[fnReg];
          if (
            (typeof target === "object" || typeof target === "function") &&
            target !== null
          ) {
            const current = (target as { name?: unknown }).name;
            if (typeof current !== "string" || current.length === 0) {
              Object.defineProperty(target, "name", {
                value: name,
                writable: false,
                enumerable: false,
                configurable: true,
              });
            }
          }
          break;
        }

        case ROP.LOAD_ARGUMENTS: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const fn = frame.fn;
          const argv = frame.argv;
          const strict = (fn.flags & 2) !== 0;
          const mappedArgs = (fn.flags & 64) !== 0;
          let mappedCells: unknown;
          if (mappedArgs) {
            const count = Math.min(fn.paramCount, argv.length);
            const mappedCellArray = createBareArray<unknown>(count);
            for (let i = 0; i < count; i++) mappedCellArray[i] = cells[i];
            mappedCells = mappedCellArray;
          }
          regs[rd] = makeArgumentsObject(
            argv,
            strict,
            mappedCells as never,
            frame.callee,
          );
          break;
        }

        case ROP.REST: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const start = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const count = Math.max(0, frame.argv.length - start);
          const rest = new Array<unknown>(count);
          for (let i = 0; i < count; i++) {
            Object.defineProperty(rest, i, {
              value: frame.argv[start + i],
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
          regs[rd] = rest;
          break;
        }

        case ROP.LOAD_NEW_TARGET: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          regs[rd] = frame.newTarget;
          break;
        }

        case ROP.SUPER_GET: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const homeReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const keyReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const home = regs[homeReg];
          if (home === null || home === undefined) {
            throw new TypeError(
              "Byteveil VM: cannot read super property of null",
            );
          }
          if (!isSuperThisReady(frame)) {
            throw new ReferenceError(
              "Byteveil VM: super property access before super() in derived constructor",
            );
          }
          regs[rd] = Reflect.get(
            Object(home),
            regs[keyReg] as PropertyKey,
            frame.thisBox.value,
          );
          break;
        }

        case ROP.SUPER_SET: {
          const homeReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const keyReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          if (!isSuperThisReady(frame)) {
            throw new ReferenceError(
              "Byteveil VM: super property access before super() in derived constructor",
            );
          }
          const home = regs[homeReg];
          if (home === null || home === undefined) {
            throw new TypeError(
              "Byteveil VM: cannot set super property on null",
            );
          }
          const propKey = toPropertyKey(regs[keyReg]);

          const ok = Reflect.set(
            Object(home),
            propKey,
            regs[valueReg],
            frame.thisBox.value,
          );
          if (!ok && frame.strict) {
            throw new TypeError(
              "Cannot assign to read only property " +
                String(propKey) +
                " of " +
                typeof home,
            );
          }
          break;
        }

        case ROP.MAKE_ACCESSOR: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const fid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const homeReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const home = regs[homeReg];
          for (let e: Env | undefined = env; e !== undefined; e = e.parent)
            escapedEnvs.add(e as object);
          const handle = createHandle(fid, env, false);
          handleHomes.set(handle, home);
          if (isObjectLike(home) && classMeta.has(home)) {
            handleBrands.set(handle, home);
          } else if (frame.brand !== undefined) {
            handleBrands.set(handle, frame.brand);
          }
          regs[rd] = handle;
          break;
        }

        case ROP.LOAD_DYNAMIC_HOME: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          regs[rd] = DYNAMIC_HOME;
          break;
        }

        case ROP.GET_PRIV_STATIC: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const pid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const objReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const receiver = regs[objReg];
          const accessScope = accessScopeOf(frame.brand);
          const found = findPrivateStatic(pid, accessScope);
          if (found === undefined) {
            throw new TypeError(
              "Byteveil VM: cannot read private static field without the declaring class",
            );
          }

          // 接收者必须是声明该私有静态成员的类句柄，嵌套类访问也不例外。
          if (
            found.scope.staticBrand !== undefined &&
            receiver !== found.scope.staticBrand
          ) {
            throw new TypeError(
              "Byteveil VM: cannot read private static field without the declaring class",
            );
          }
          regs[rd] = found.map.get(pid);
          break;
        }

        case ROP.SET_PRIV_STATIC: {
          const pid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const accessScope = accessScopeOf(frame.brand);
          const found = findPrivateStatic(pid, accessScope);
          const owner =
            found?.scope.staticBrand ??
            (isObjectLike(frame.thisBox.value)
              ? frame.thisBox.value
              : frame.brand);
          if (
            found !== undefined &&
            found.scope === accessScope &&
            found.scope.staticBrand !== undefined &&
            frame.thisBox.value !== found.scope.staticBrand
          ) {
            throw new TypeError(
              "Byteveil VM: cannot set private static field without the declaring class",
            );
          }
          if (isObjectLike(owner) && !Object.isExtensible(owner)) {
            throw new TypeError(
              "Byteveil VM: cannot add private field to a non-extensible object",
            );
          }
          let map = found?.map;
          if (map === undefined) {
            map = privateStaticByScope.get(accessScope);
            if (!map) {
              map = new Map();
              privateStaticByScope.set(accessScope, map);
            }
          }
          map.set(pid, regs[valueReg]);
          break;
        }

        case ROP.INIT_PRIV_STATIC: {
          const pid = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const ownerReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const owner = regs[ownerReg];
          if (isObjectLike(owner) && !Object.isExtensible(owner)) {
            throw new TypeError(
              "Byteveil VM: cannot add private field to a non-extensible object",
            );
          }
          const scope = scopeOfBrand(owner) ?? accessScopeOf(frame.brand);
          if (scope.staticBrand === undefined && isObjectLike(owner)) {
            scope.staticBrand = owner;
          }
          let map = privateStaticByScope.get(scope);
          if (!map) {
            map = new Map();
            privateStaticByScope.set(scope, map);
          }
          map.set(pid, regs[valueReg]);
          break;
        }

        case ROP.INIT_FN_NAME: {
          const slot = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const cell = cells[slot];
          if (!cell) throw new Error("Byteveil VM: cell index out of range");
          cell.value = frame.callee;
          cell.state |= INIT | FN_NAME;
          break;
        }

        case ROP.LOAD_TEMPLATE_CACHE: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          regs[rd] = templateCache.get(
            module.constants[k] as unknown as number,
          );
          break;
        }

        case ROP.STORE_TEMPLATE_CACHE: {
          const src = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const k = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          templateCache.set(
            module.constants[k] as unknown as number,
            regs[src],
          );
          break;
        }

        case ROP.MAKE_TEMPLATE_OBJECT: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const cookedReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const rawReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const raw = regs[rawReg];
          const cooked = regs[cookedReg] as object;
          Object.freeze(raw);
          Object.defineProperty(cooked, "raw", {
            value: raw,
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.freeze(cooked);
          regs[rd] = cooked;
          break;
        }

        case ROP.SET_PROTO_LITERAL: {
          const objReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const valueReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const pv = regs[valueReg];
          if (
            pv === null ||
            typeof pv === "object" ||
            typeof pv === "function"
          ) {
            Object.setPrototypeOf(Object(regs[objReg]), pv);
          }
          break;
        }

        case ROP.SUPER_CONSTRUCT_SPREAD: {
          const rd = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const fnReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const argsReg = code[pc]! | (code[pc + 1]! << 8);
          pc += 2;
          const callee = regs[fnReg];
          const args = regs[argsReg] as unknown[];
          recordConstructFeedback(frame, opPc, callee);
          const superBindTarget = superBindTargetOf(frame);
          if (
            (typeof callee === "function" && classMeta.has(callee)) ||
            isRegHandle(callee)
          ) {
            beginConstruct(state, callee, args, rd, {
              newTarget: frame.newTarget ?? callee,
              newTargetProto: frame.newTargetProto,
              superBindTarget,
              derivedBrand: frame.brand,
            });
          } else if (typeof callee === "function") {
            const nt = (frame.newTarget ?? callee) as new (
              ...a: unknown[]
            ) => unknown;
            assertNoDynamicCodeConstruct(
              callee,
              isFunctionSubclassNewTarget(frame.newTarget ?? callee),
            );

            const constructed = Reflect.construct(
              callee as new (...a: unknown[]) => unknown,
              args,
              nt,
            );
            if (superBindTarget !== undefined) {
              applySuperBind(superBindTarget, constructed);
            }
            regs[rd] = constructed;
          } else {
            throw new TypeError(`${String(callee)} is not a constructor`);
          }
          break;
        }

        default:
          throw new Error(`Byteveil VM: invalid opcode ${op}`);
      }
    } catch (thrown) {
      frame.pc = pc;
      throw thrown;
    }
    return pc;
  };

  // —— 驱动与生成器 / 异步调度 ——
  const runStateSync = function (state: ExecState): unknown {
    for (;;) {
      const frame = state.frames[state.frames.length - 1];
      if (!frame) return undefined;
      const code = frame.code;
      const regs = frame.regs;
      const env: Env = frame.env;
      const cells: Cell[] = env.cells;
      let pc = frame.pc;
      if (pc >= code.length) {
        // 自然结束：没有显式返回值的函数返回 undefined（构造器返回实例）。
        try {
          const done = completeFrame(state, frame, undefined);
          if (done.top) return done.value;
        } catch (thrown) {
          const dispatched = routeThrow(state, thrown, pc, frame);
          if (!dispatched.handled) throw dispatched.thrown;
        }
        continue;
      }
      const opPc = pc;
      try {
        const op = code[pc++]!;
        // 与生成器驱动一致：热指令优先排列以压缩热分支的代码布局，
        // 保持 fallthrough 指令组整体不拆分（见 runState 中的说明）。
        switch (op) {
          case ROP.LD_CONST: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const k = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = module.constants[k];
            break;
          }

          case ROP.LD_UNDEFINED: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = undefined;
            break;
          }

          case ROP.MOV: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = regs[rs];
            break;
          }

          case ROP.LOAD_LOCAL: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = loadCell(
              cells[slot],
              "Byteveil VM: cell index out of range",
            ).value;
            break;
          }

          case ROP.STORE_LOCAL: {
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            storeCell(cells[slot], regs[rs], frame.strict);
            break;
          }

          case ROP.INIT_BINDING: {
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const cell = cells[slot];
            if (!cell) throw new Error("Byteveil VM: cell index out of range");
            cell.value = regs[rs];
            cell.state |= INIT;
            break;
          }

          case ROP.MARK_TDZ: {
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const cell = cells[slot];
            if (cell) cell.state = (cell.state | TDZ) & ~INIT;
            break;
          }

          case ROP.COPY_LOCAL: {
            const dst = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const src = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;

            const value = loadCell(
              cells[src],
              "Byteveil VM: cell index out of range",
            ).value;
            storeCell(cells[dst], value, frame.strict);
            break;
          }

          case ROP.ADD:
          case ROP.SUB:
          case ROP.MUL:
          case ROP.DIV:
          case ROP.MOD:
          case ROP.EXP:
          case ROP.BIT_AND:
          case ROP.BIT_OR:
          case ROP.BIT_XOR:
          case ROP.SHL:
          case ROP.SHR:
          case ROP.USHR:
          case ROP.EQ:
          case ROP.NEQ:
          case ROP.SEQ:
          case ROP.SNEQ:
          case ROP.LT:
          case ROP.GT:
          case ROP.LE:
          case ROP.GE:
          case ROP.IN:
          case ROP.INSTANCEOF: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const a = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const b = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;

            // ROP 与 BIN_KIND 对 ==/!= 与 ===/!== 的排列顺序不同，
            // 不能只按差值线性映射，否则宽松/严格相等会被对调。
            let kind: BinKind;
            switch (op) {
              case ROP.EQ:
                kind = BIN_KIND.EQ;
                break;

              case ROP.NEQ:
                kind = BIN_KIND.NEQ;
                break;

              case ROP.SEQ:
                kind = BIN_KIND.SEQ;
                break;

              case ROP.SNEQ:
                kind = BIN_KIND.SNEQ;
                break;

              default:
                kind = (op - ROP.ADD + BIN_KIND.ADD) as BinKind;
                break;
            }
            regs[rd] = evaluateBinary(
              frame.functionId,
              opPc,
              kind,
              regs[a],
              regs[b],
            );
            break;
          }

          case ROP.BIN_CONST: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const kind = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const k = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = evaluateBinary(
              frame.functionId,
              opPc,
              kind as BinKind,
              regs[rs],
              module.constants[k] as RegConstant,
            );
            break;
          }

          case ROP.JUMP: {
            const target = code[pc]! | (code[pc + 1]! << 8);
            pc = target;
            break;
          }

          case ROP.JUMP_IF_FALSE: {
            const cond = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const target = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            if (!regs[cond]) pc = target;
            break;
          }

          case ROP.GET_PROP_CONST: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const base = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const k = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const receiver = regs[base];
            const key = toPropertyKey(module.constants[k]);
            if (recordBinaryFeedback) {
              regs[rd] = feedback.readPropertyCached(
                frame.functionId,
                opPc,
                receiver,
                key,
                true,
                () => readProp(receiver, key, readPrivateFromBrand),
              );
            } else {
              regs[rd] = readProp(receiver, key, readPrivateFromBrand);
            }
            break;
          }

          case ROP.GET_PROP: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const base = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const keyReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const key = toPropertyKey(regs[keyReg]);
            // 属性读取走内联缓存：只缓存被 VM 跟踪对象上的自有数据属性，
            // getter / Proxy / 原型链变化均会回退到通用读取，语义不变。
            // 未跟踪（宿主）对象不参与缓存，直接读取。
            regs[rd] = feedback.readPropertyCached(
              frame.functionId,
              opPc,
              regs[base],
              key,
              isTrackedObject(regs[base]),
              () => readProp(regs[base], key, readPrivateFromBrand),
            );
            break;
          }

          case ROP.SET_PROP: {
            const base = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const key = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const value = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const obj = regs[base];
            if (obj === null || obj === undefined) {
              throw new TypeError(`cannot set property of ${String(obj)}`);
            }
            const propKey = toPropertyKey(regs[key]);
            const propValue = regs[value];
            if (typeof propKey === "string" && propKey.startsWith("__bvP")) {
              let cur: unknown = obj;
              let found = false;
              while (cur !== null && cur !== undefined) {
                try {
                  if (
                    Object.prototype.hasOwnProperty.call(Object(cur), propKey)
                  ) {
                    found = true;
                    break;
                  }
                } catch {
                  break;
                }
                try {
                  cur = Object.getPrototypeOf(cur);
                } catch {
                  break;
                }
              }
              if (!found) {
                throw new TypeError(
                  "Byteveil VM: cannot set private member on an object which did not contain it",
                );
              }
            }
            feedback.writePropertyCached(
              frame.functionId,
              opPc,
              obj,
              propKey,
              propValue,
              isTrackedObject(obj),
              () => {
                // 用 Reflect.set 拿回 [[Set]] 成功与否：运行时模块本身是严格模式，
                // 直接赋值会让用户 sloppy 代码在只读属性上错误地抛 TypeError。
                // 原始值接收者也要走 ToObject 后的 [[Set]]：原型链上的 Proxy
                // set 陷阱可被观察，且 receiver 保持原始值。
                const ok = Reflect.set(
                  Object(obj),
                  propKey,
                  propValue,
                  obj as object,
                );
                if (!ok && frame.strict) {
                  throw new TypeError(
                    `Cannot assign to read only property '${String(propKey)}' of ${typeof obj}`,
                  );
                }
              },
            );
            break;
          }

          case ROP.LOAD_GLOBAL: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const k = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const name = module.constants[k];
            if (typeof name !== "string") {
              throw new Error("Byteveil VM: invalid global name constant");
            }

            // 全局词法环境优先于全局对象属性（realm 内跨执行器共享同一份词法表）。
            if (globalLex.has(name)) {
              regs[rd] = loadCell(
                globalLex.get(name),
                "Byteveil VM: cell index out of range",
              ).value;
            } else {
              const fid = fnByName.get(name);
              if (fid !== undefined) {
                let handle = handles.get(fid);
                if (!handle) {
                  handle = createHandle(fid);
                  handles.set(fid, handle);
                }
                regs[rd] = handle;
              } else if (isHostLexical(name)) {
                regs[rd] = readHostLexical(name);
              } else if (name in globals) {
                const receiver = Object.hasOwn(globals, name)
                  ? globals
                  : globalReceiver;
                regs[rd] = Reflect.get(globals, name, receiver);
              } else {
                throw new ReferenceError(`${name} is not defined`);
              }
            }
            break;
          }

          case ROP.LOAD_THIS: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = frame.thisBox.value;
            break;
          }

          case ROP.CALL: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const calleeReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const thisReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const argStart = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const argc = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const callee = resolveExternalHandle(regs[calleeReg]);
            const thisArg = regs[thisReg];
            const argv = createBareArray<unknown>(argc);
            for (let i = 0; i < argc; i++) argv[i] = regs[argStart + i];
            const calleeObj =
              callee !== null &&
              (typeof callee === "object" || typeof callee === "function")
                ? callee
                : undefined;
            const cached =
              calleeObj === undefined
                ? undefined
                : feedback.lookupCallSite(
                    frame.functionId,
                    opPc,
                    calleeObj,
                    handleEpoch,
                  );
            if (cached !== undefined) {
              if (cached.kind === "vm") {
                invokeHandleMeta(
                  calleeObj as RegHandle,
                  argv,
                  thisArg,
                  frame,
                  rd,
                  state,
                  cached.functionId!,
                  cached.flags!,
                  cached.env as Env | undefined,
                  handleBrands.get(calleeObj!),
                  handleHomes.get(calleeObj!),
                );
              } else {
                assertNoDynamicCode(calleeObj);
                regs[rd] = Reflect.apply(
                  calleeObj as (...a: unknown[]) => unknown,
                  thisArg,
                  argv,
                );
              }
            } else if (isRegHandle(callee)) {
              const flags = module.functions[callee.functionId]?.flags ?? 0;
              feedback.recordCallSite(
                frame.functionId,
                opPc,
                callee,
                "vm",
                handleEpoch,
                callee.functionId,
                flags,
                callee.env,
              );
              invokeHandleMeta(
                callee,
                argv,
                thisArg,
                frame,
                rd,
                state,
                callee.functionId,
                flags,
                callee.env,
                handleBrands.get(callee),
                handleHomes.get(callee),
              );
            } else if (typeof callee === "function") {
              assertNoDynamicCode(callee);
              feedback.recordCallSite(
                frame.functionId,
                opPc,
                callee,
                "host",
                handleEpoch,
              );
              regs[rd] = Reflect.apply(
                callee as (...a: unknown[]) => unknown,
                thisArg,
                argv,
              );
            } else {
              const site = feedback.callSiteAt(frame.functionId, opPc);
              site.misses++;
              site.lastKind = "other";
              throw new TypeError(`${String(callee)} is not a function`);
            }
            break;
          }

          case ROP.RETURN: {
            const rvReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const value = regs[rvReg];
            const done = completeFrame(state, frame, value);
            if (done.top) return done.value;
            break;
          }

          case ROP.LOAD_UP: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const depth = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const _cell = accessCell(frame, depth, slot);
            regs[rd] = loadCell(
              _cell,
              "Byteveil VM: cell index out of range",
            ).value;
            break;
          }

          case ROP.ACCUM_LOCAL: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const firstSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const secondSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            const tv = firstCell.value;
            const sv = secondCell.value;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof tv === "number" &&
              typeof sv === "number"
            ) {
              next = applyNumericBinary(kind, tv, sv);
            } else if (
              !recordBinaryFeedback &&
              kind === BIN_KIND.ADD &&
              isPrimitiveStringConcat(tv, sv)
            ) {
              next = (tv as string) + (sv as string);
            } else {
              next = evaluateBinary(frame.functionId, opPc, kind, tv, sv);
            }
            storeCell(firstCell, next, frame.strict);
            break;
          }

          case ROP.ACCUM_CONST_LOCAL: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const k = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const cell = loadCell(
              cells[slot],
              "Byteveil VM: cell index out of range",
            );
            const tv = cell.value;
            const cv = module.constants[k] as RegConstant;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof tv === "number" &&
              typeof cv === "number"
            ) {
              next = applyNumericBinary(kind, tv, cv);
            } else if (
              !recordBinaryFeedback &&
              kind === BIN_KIND.ADD &&
              isPrimitiveStringConcat(tv, cv)
            ) {
              next = (tv as string) + (cv as string);
            } else {
              next = evaluateBinary(frame.functionId, opPc, kind, tv, cv);
            }
            storeCell(cell, next, frame.strict);
            break;
          }

          case ROP.CMP_BRANCH_LOCAL: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const firstSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const secondSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const target = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            const a = firstCell.value;
            const b = secondCell.value;
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof a === "number" &&
              typeof b === "number"
            ) {
              cond = applyNumericBinary(kind, a, b);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, a, b);
            }
            if (!cond) pc = target;
            break;
          }

          case ROP.CMP_LOCAL_CONST: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const firstSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const k = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const target = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const a = firstCell.value;
            const b = module.constants[k] as RegConstant;
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof a === "number" &&
              typeof b === "number"
            ) {
              cond = applyNumericBinary(kind, a, b);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, a, b);
            }
            if (!cond) pc = target;
            break;
          }

          case ROP.INC_CMP_LOCAL: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const firstSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const secondSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const target = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            const raw = firstCell.value;
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            const inc = typeof v === "bigint" ? v + 1n : v + 1;
            storeCell(firstCell, inc, frame.strict);
            const rhs = secondCell.value;
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof inc === "number" &&
              typeof rhs === "number"
            ) {
              cond =
                kind === BIN_KIND.LT
                  ? inc < rhs
                  : applyNumericBinary(kind, inc, rhs);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, inc, rhs);
            }
            if (!cond) pc = target;
            break;
          }

          case ROP.INC_CMP_LOCAL_PROP_CONST: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const firstSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const objectSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const k = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const target = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const objectCell = loadCell(
              cells[objectSlot],
              "Byteveil VM: cell index out of range",
            );
            const key = module.constants[k];
            const raw = firstCell.value;
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            const inc = typeof v === "bigint" ? v + 1n : v + 1;
            storeCell(firstCell, inc, frame.strict);
            const prop = readProp(objectCell.value, key, readPrivateFromBrand);
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof inc === "number" &&
              typeof prop === "number"
            ) {
              cond =
                kind === BIN_KIND.LT
                  ? inc < prop
                  : applyNumericBinary(kind, inc, prop);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, inc, prop);
            }
            if (!cond) pc = target;
            break;
          }

          case ROP.FUSED_LOOP_BODY: {
            let p = pc;
            const subkind = code[p]! | (code[p + 1]! << 8);
            const accumSubkind = subkind & 3;
            const cmpIsProp = (subkind & 4) !== 0;
            p += 2;
            const accumKind = (code[p]! | (code[p + 1]! << 8)) as BinKind;
            p += 2;
            const a = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const b = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const c = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const cmpKind = (code[p]! | (code[p + 1]! << 8)) as BinKind;
            p += 2;
            const firstSlot = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const secondSlot = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const keyIdx = code[p]! | (code[p + 1]! << 8);
            p += 2;
            const exitPc = code[p]! | (code[p + 1]! << 8);
            pc = p + 2;
            const cells = env.cells;
            const isPropCmp = cmpIsProp || accumSubkind === 1;
            const keyConst = isPropCmp ? module.constants[keyIdx] : undefined;
            const accumConst =
              accumSubkind === 2 ? module.constants[b] : undefined;
            const targetCell = loadCell(
              cells[a],
              "Byteveil VM: cell index out of range",
            );
            const cmpFirstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            for (;;) {
              const tv0 = targetCell.value;
              let next: unknown;
              if (accumSubkind === 0) {
                const sourceCell = loadCell(
                  cells[b],
                  "Byteveil VM: cell index out of range",
                );
                const tv = tv0;
                const sv = sourceCell.value;
                if (
                  !recordBinaryFeedback &&
                  accumKind <= BIN_KIND.GE &&
                  typeof tv === "number" &&
                  typeof sv === "number"
                ) {
                  next = applyNumericBinary(accumKind, tv, sv);
                } else if (
                  !recordBinaryFeedback &&
                  accumKind === BIN_KIND.ADD &&
                  isPrimitiveStringConcat(tv, sv)
                ) {
                  next = (tv as string) + (sv as string);
                } else {
                  next = evaluateBinary(
                    frame.functionId,
                    opPc,
                    accumKind,
                    tv,
                    sv,
                  );
                }
              } else if (accumSubkind === 1) {
                const baseCell = loadCell(
                  cells[b],
                  "Byteveil VM: cell index out of range",
                );
                const indexCell = loadCell(
                  cells[c],
                  "Byteveil VM: cell index out of range",
                );
                const prop = readProp(
                  baseCell.value,
                  indexCell.value,
                  readPrivateFromBrand,
                );
                const tv = tv0;
                if (
                  !recordBinaryFeedback &&
                  accumKind <= BIN_KIND.GE &&
                  typeof tv === "number" &&
                  typeof prop === "number"
                ) {
                  next = applyNumericBinary(accumKind, tv, prop);
                } else if (
                  !recordBinaryFeedback &&
                  accumKind === BIN_KIND.ADD &&
                  isPrimitiveStringConcat(tv, prop)
                ) {
                  next = (tv as string) + (prop as string);
                } else {
                  next = evaluateBinary(
                    frame.functionId,
                    opPc,
                    accumKind,
                    tv,
                    prop,
                  );
                }
              } else if (accumSubkind === 2) {
                const tv = tv0;
                if (
                  !recordBinaryFeedback &&
                  accumKind <= BIN_KIND.GE &&
                  typeof tv === "number" &&
                  typeof accumConst === "number"
                ) {
                  next = applyNumericBinary(accumKind, tv, accumConst);
                } else if (
                  !recordBinaryFeedback &&
                  accumKind === BIN_KIND.ADD &&
                  isPrimitiveStringConcat(tv, accumConst)
                ) {
                  next = (tv as string) + (accumConst as string);
                } else {
                  next = evaluateBinary(
                    frame.functionId,
                    opPc,
                    accumKind,
                    tv,
                    accumConst as RegConstant,
                  );
                }
              } else {
                const mulFirst = loadCell(
                  cells[b],
                  "Byteveil VM: cell index out of range",
                );
                const mulSecond = loadCell(
                  cells[c],
                  "Byteveil VM: cell index out of range",
                );
                const tv = tv0;
                const fv = mulFirst.value;
                const sv = mulSecond.value;
                if (
                  !recordBinaryFeedback &&
                  typeof tv === "number" &&
                  typeof fv === "number" &&
                  typeof sv === "number"
                ) {
                  next = tv + fv * sv;
                } else {
                  const product = evaluateBinary(
                    frame.functionId,
                    opPc + 1,
                    BIN_KIND.MUL,
                    fv,
                    sv,
                  );
                  next = evaluateBinary(
                    frame.functionId,
                    opPc,
                    BIN_KIND.ADD,
                    tv,
                    product,
                  );
                }
              }
              storeCell(targetCell, next, frame.strict);

              const raw = cmpFirstCell.value;
              const v = typeof raw === "bigint" ? raw : toNumeric(raw);
              const inc = typeof v === "bigint" ? v + 1n : v + 1;
              storeCell(cmpFirstCell, inc, frame.strict);
              let rhs: unknown;
              if (isPropCmp) {
                const obj = loadCell(
                  cells[secondSlot],
                  "Byteveil VM: cell index out of range",
                );
                rhs = readProp(obj.value, keyConst, readPrivateFromBrand);
              } else {
                rhs = secondCell.value;
              }
              let cond: unknown;
              if (
                !recordBinaryFeedback &&
                cmpKind <= BIN_KIND.GE &&
                typeof inc === "number" &&
                typeof rhs === "number"
              ) {
                cond =
                  cmpKind === BIN_KIND.LT
                    ? inc < rhs
                    : applyNumericBinary(cmpKind, inc, rhs);
              } else {
                cond = evaluateBinary(
                  frame.functionId,
                  opPc + 2,
                  cmpKind,
                  inc,
                  rhs,
                );
              }
              if (!cond) {
                pc = exitPc;
                break;
              }
            }
            break;
          }

          case ROP.NOP:
            break;

          case ROP.MARK_CONST: {
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const cell = cells[slot];
            if (cell) cell.state |= CONST;
            break;
          }

          case ROP.NEG: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = -(regs[rs] as number);
            break;
          }

          case ROP.NOT: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = !regs[rs];
            break;
          }

          case ROP.BIT_NOT: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = ~(regs[rs] as number);
            break;
          }

          case ROP.TYPEOF: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const value = regs[rs];
            regs[rd] = isRegHandle(value) ? "function" : typeof value;
            break;
          }

          case ROP.VOID: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = void regs[rs];
            break;
          }

          case ROP.TO_NUMERIC: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = toNumeric(regs[rs]);
            break;
          }

          case ROP.TO_NUMBER: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const v = regs[rs];
            if (typeof v === "bigint" || typeof v === "symbol") {
              throw new TypeError(
                "Byteveil VM: cannot convert BigInt or Symbol to number",
              );
            }
            regs[rd] = Number(v);
            break;
          }

          case ROP.INC_NUMERIC: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const raw = regs[rs];
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            regs[rd] = typeof v === "bigint" ? v + 1n : v + 1;
            break;
          }

          case ROP.DEC_NUMERIC: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const raw = regs[rs];
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            regs[rd] = typeof v === "bigint" ? v - 1n : v - 1;
            break;
          }

          case ROP.TO_PROPERTY_KEY: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = toPropertyKey(regs[rs]);
            break;
          }

          case ROP.CMP_BRANCH: {
            const kind = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const a = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const b = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const target = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;

            const result = evaluateBinary(
              frame.functionId,
              opPc,
              kind as BinKind,
              regs[a],
              regs[b],
            );
            if (!result) pc = target;
            break;
          }

          case ROP.NEW_OBJECT: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const obj = {};
            trackObject(obj);
            regs[rd] = obj;
            break;
          }

          case ROP.MAKE_ARRAY: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const start = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const count = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const arr = new Array<unknown>(count);

            // CreateDataProperty：数组元素不能沿原型链触发数字 setter / 只读属性。
            for (let i = 0; i < count; i++) {
              Object.defineProperty(arr, i, {
                value: regs[start + i],
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
            trackObject(arr);
            regs[rd] = arr;
            break;
          }

          case ROP.MAKE_OBJECT: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const start = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const count = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const obj: Record<PropertyKey, unknown> = {};
            for (let i = 0; i < count; i++) {
              const key = toPropertyKey(regs[start + i * 2]);
              const value = regs[start + i * 2 + 1];
              Object.defineProperty(obj, key, {
                value,
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
            trackObject(obj);
            regs[rd] = obj;
            break;
          }

          case ROP.DEFINE_DATA_PROPERTY: {
            const objReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const keyReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const valueReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const obj = regs[objReg];
            if (obj === null || obj === undefined) {
              throw new TypeError("cannot define property on null/undefined");
            }
            Object.defineProperty(obj, toPropertyKey(regs[keyReg]), {
              value: regs[valueReg],
              writable: true,
              enumerable: true,
              configurable: true,
            });
            break;
          }

          case ROP.ARRAY_PUSH: {
            const arrReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const valueReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const arr = regs[arrReg];
            if (!Array.isArray(arr)) {
              throw new TypeError("array-push target is not an array");
            }
            const value = regs[valueReg];
            const len = arr.length;
            Object.defineProperty(arr, len, {
              value,
              writable: true,
              enumerable: true,
              configurable: true,
            });
            break;
          }

          case ROP.THROW: {
            const rvReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            throw regs[rvReg];
          }

          case ROP.HALT: {
            return undefined;
          }

          case ROP.STORE_UP: {
            const depth = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rs = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            storeCell(accessCell(frame, depth, slot), regs[rs], frame.strict);
            break;
          }

          case ROP.MAKE_CLOSURE: {
            frame.madeClosure = true;
            // 闭包捕获当前帧的词法环境链：整条链上的 Cell 数组都可能逃逸，
            // 不得回收复用。
            for (let e: Env | undefined = env; e !== undefined; e = e.parent) {
              escapedEnvs.add(e as object);
            }
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const fid = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            for (let e: Env | undefined = env; e !== undefined; e = e.parent)
              escapedEnvs.add(e as object);
            const handle = createHandle(fid, env);

            // 私有名品牌属于词法环境：嵌套普通函数 / 箭头函数都必须继承。
            if (frame.brand !== undefined) {
              handleBrands.set(handle, frame.brand);
            }

            // 箭头函数没有自己的 [[HomeObject]]，super 必须沿词法外层方法的 home 解析。
            if (((module.functions[fid]?.flags ?? 0) & 8) !== 0) {
              if (frame.homeObject !== undefined) {
                handleHomes.set(handle, frame.homeObject);
              }
              if (frame.superBox !== undefined) {
                handleSuperBoxes.set(handle, frame.superBox);
              }
              handleThisBoxes.set(handle, frame.thisBox);
            }
            regs[rd] = handle;
            break;
          }

          case ROP.GET_ITERATOR: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const src = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = openIterator(regs[src]);
            break;
          }

          case ROP.ITERATOR_STEP: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const itReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const iterator = regs[itReg];
            const next = Reflect.get(Object(iterator), "next");
            const result = Reflect.apply(next, iterator, []);

            // IteratorStep 要求 next() 返回对象，原始值会在后续取 done 时静默装箱。
            if (
              result === null ||
              (typeof result !== "object" && typeof result !== "function")
            ) {
              throw new TypeError("Iterator result is not an object");
            }
            regs[rd] = result;
            break;
          }

          case ROP.ITERATOR_OPEN: {
            const rd = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const src = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            regs[rd] = openIterator(regs[src]);
            break;
          }

          case ROP.ITERATOR_NEXT: {
            const rdVal = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const rdDone = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const iterReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const nextReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const iterator = regs[iterReg];
            const next = regs[nextReg];

            const result = Reflect.apply(
              next as (...a: unknown[]) => unknown,
              iterator,
              [],
            );
            if (
              result === null ||
              (typeof result !== "object" && typeof result !== "function")
            ) {
              throw new TypeError("Iterator result is not an object");
            }
            if (Reflect.get(result, "done")) {
              regs[rdVal] = undefined;
              regs[rdDone] = true;
            } else {
              regs[rdVal] = Reflect.get(result, "value");
              regs[rdDone] = false;
            }
            break;
          }

          case ROP.ITERATOR_CLOSE: {
            const itReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            closeIterator(regs[itReg], false);
            break;
          }

          case ROP.ITERATOR_CLOSE_THROW: {
            const itReg = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;

            // return 完成（生成器 .return）时关闭错误必须传播；throw 完成才吞掉。
            closeIterator(
              regs[itReg],
              !(frame.handlerCompletion instanceof ReturnSignal),
            );
            break;
          }

          case ROP.ACCUM_PROP_CONST:
          case ROP.ACCUM_PROP_LOCAL: {
            const isConst = op === ROP.ACCUM_PROP_CONST;
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const targetSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const keyIdx = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            let value: unknown;
            if (isConst) {
              const valueIdx = code[pc]! | (code[pc + 1]! << 8);
              pc += 2;
              value = module.constants[valueIdx];
            }
            const targetCell = cells[targetSlot];
            if (!targetCell || (targetCell.state & INIT) === 0) {
              throw new ReferenceError(
                "Byteveil VM: cannot access binding before initialization",
              );
            }
            if (!isConst) {
              const sourceSlot = code[pc]! | (code[pc + 1]! << 8);
              pc += 2;
              const sourceCell = cells[sourceSlot];
              if (!sourceCell || (sourceCell.state & INIT) === 0) {
                throw new ReferenceError(
                  "Byteveil VM: cannot access binding before initialization",
                );
              }
              value = sourceCell.value;
            }
            const key = module.constants[keyIdx] as unknown as PropertyKey;
            const container = targetCell.value as Record<PropertyKey, unknown>;

            const next = evaluateBinary(
              frame.functionId,
              opPc,
              kind,
              container[key],
              value,
            );
            if ((targetCell.state & CONST) !== 0) {
              throw new TypeError("Assignment to constant variable");
            }
            if ((targetCell.state & FN_NAME) !== 0) {
              if (frame.strict) {
                throw new TypeError("Assignment to constant variable");
              }
              break;
            }
            if (
              (targetCell.state & TDZ) !== 0 &&
              (targetCell.state & INIT) === 0
            ) {
              throw new ReferenceError(
                "Byteveil VM: cannot access binding before initialization",
              );
            }
            container[key] = next;
            targetCell.state |= INIT;
            break;
          }

          case ROP.UPDATE_LOCAL: {
            const kind = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const slot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const cell = loadCell(
              cells[slot],
              "Byteveil VM: cell index out of range",
            );
            const raw = cell.value;
            const v = typeof raw === "bigint" ? raw : toNumeric(raw);
            const next =
              kind === 0
                ? typeof v === "bigint"
                  ? v + 1n
                  : v + 1
                : typeof v === "bigint"
                  ? v - 1n
                  : v - 1;
            storeCell(cell, next, frame.strict);
            break;
          }

          case ROP.ACCUM_LOCAL_INDEX_LOCAL: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const targetSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const baseSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const indexSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const targetCell = loadCell(
              cells[targetSlot],
              "Byteveil VM: cell index out of range",
            );
            const baseCell = loadCell(
              cells[baseSlot],
              "Byteveil VM: cell index out of range",
            );
            const indexCell = loadCell(
              cells[indexSlot],
              "Byteveil VM: cell index out of range",
            );
            const prop = readProp(
              baseCell.value,
              indexCell.value,
              readPrivateFromBrand,
            );
            const tv = targetCell.value;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof tv === "number" &&
              typeof prop === "number"
            ) {
              next = applyNumericBinary(kind, tv, prop);
            } else if (
              !recordBinaryFeedback &&
              kind === BIN_KIND.ADD &&
              isPrimitiveStringConcat(tv, prop)
            ) {
              next = (tv as string) + (prop as string);
            } else {
              next = evaluateBinary(frame.functionId, opPc, kind, tv, prop);
            }
            storeCell(targetCell, next, frame.strict);
            break;
          }

          case ROP.ACCUM_LOCAL_PROP_CONST: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const targetSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const baseSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const keyIdx = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const targetCell = loadCell(
              cells[targetSlot],
              "Byteveil VM: cell index out of range",
            );
            const baseCell = loadCell(
              cells[baseSlot],
              "Byteveil VM: cell index out of range",
            );
            const key = module.constants[keyIdx];
            const prop = recordBinaryFeedback
              ? feedback.readPropertyCached(
                  frame.functionId,
                  opPc,
                  baseCell.value,
                  toPropertyKey(key),
                  true,
                  () => readProp(baseCell.value, key, readPrivateFromBrand),
                )
              : readProp(baseCell.value, key, readPrivateFromBrand);
            const tv = targetCell.value;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof tv === "number" &&
              typeof prop === "number"
            ) {
              next = applyNumericBinary(kind, tv, prop);
            } else if (
              !recordBinaryFeedback &&
              kind === BIN_KIND.ADD &&
              isPrimitiveStringConcat(tv, prop)
            ) {
              next = (tv as string) + (prop as string);
            } else {
              next = evaluateBinary(frame.functionId, opPc, kind, tv, prop);
            }
            storeCell(targetCell, next, frame.strict);
            break;
          }

          case ROP.ACCUM_LOCAL_MUL: {
            const targetSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const firstSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const secondSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const targetCell = loadCell(
              cells[targetSlot],
              "Byteveil VM: cell index out of range",
            );
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const secondCell = loadCell(
              cells[secondSlot],
              "Byteveil VM: cell index out of range",
            );
            const tv = targetCell.value;
            const fv = firstCell.value;
            const sv = secondCell.value;
            let next: unknown;
            if (
              !recordBinaryFeedback &&
              typeof tv === "number" &&
              typeof fv === "number" &&
              typeof sv === "number"
            ) {
              next = tv + fv * sv;
            } else {
              const product = evaluateBinary(
                frame.functionId,
                opPc + 1,
                BIN_KIND.MUL,
                fv,
                sv,
              );
              next = evaluateBinary(
                frame.functionId,
                opPc,
                BIN_KIND.ADD,
                tv,
                product,
              );
            }
            storeCell(targetCell, next, frame.strict);
            break;
          }

          case ROP.CMP_LOCAL_PROP_CONST: {
            const kind = (code[pc]! | (code[pc + 1]! << 8)) as BinKind;
            pc += 2;
            const firstSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const objectSlot = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const k = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const target = code[pc]! | (code[pc + 1]! << 8);
            pc += 2;
            const firstCell = loadCell(
              cells[firstSlot],
              "Byteveil VM: cell index out of range",
            );
            const objectCell = loadCell(
              cells[objectSlot],
              "Byteveil VM: cell index out of range",
            );
            const key = module.constants[k];
            const prop = readProp(objectCell.value, key, readPrivateFromBrand);
            const a = firstCell.value;
            let cond: unknown;
            if (
              !recordBinaryFeedback &&
              kind <= BIN_KIND.GE &&
              typeof a === "number" &&
              typeof prop === "number"
            ) {
              cond = applyNumericBinary(kind, a, prop);
            } else {
              cond = evaluateBinary(frame.functionId, opPc, kind, a, prop);
            }
            if (!cond) pc = target;
            break;
          }

          default:
            pc = runColdOpsSync(state, frame, op, pc, opPc);
            break;
        }
        // pc 为循环内局部变量：每轮结束写回帧，保证异常路由、
        // 跨帧调用与挂起恢复时帧上的程序计数器始终一致。
        frame.pc = pc;
      } catch (thrown) {
        frame.pc = pc;
        const dispatched = routeThrow(state, thrown, opPc, frame);
        if (!dispatched.handled) throw dispatched.thrown;
      }
    }
    return undefined;
  };

  // —— 驱动与生成器 / 异步调度 ——
  const finishSync = (state: ExecState, driver: RegDriving): unknown => {
    const step = driver.next();
    if (!step.done) {
      throw new Error(
        "Byteveil VM: synchronous function suspended unexpectedly",
      );
    }
    return step.value;
  };

  /**
   * 宿主 `new` / `Reflect.construct` 构造普通寄存器函数句柄。
   * 与 ROP.CONSTRUCT 共享构造帧约定：实例原型取 newTarget.prototype，
   * 帧内 new.target 指向实际 newTarget，返回值按构造器规则决定。
   */
  const constructValue = (
    callee: RegHandle,
    argv: readonly unknown[],
    newTarget: object,
  ): unknown => {
    if (nonConstructableHandles.has(callee)) {
      throw new TypeError(`${String(callee)} is not a constructor`);
    }
    const ntProto = (newTarget as { prototype?: unknown }).prototype;
    let realmProto: unknown = Object.prototype;
    try {
      const fnProto = Object.getPrototypeOf(newTarget);
      const objProto = Object.getPrototypeOf(fnProto);
      if (isObjectLike(objProto)) realmProto = objProto;
    } catch {
      realmProto = Object.prototype;
    }
    const fallbackProto = (callee as unknown as { prototype?: unknown })
      .prototype;
    const proto = isObjectLike(ntProto)
      ? ntProto
      : isObjectLike(realmProto)
        ? realmProto
        : isObjectLike(fallbackProto)
          ? fallbackProto
          : Object.prototype;
    const instance = Object.create(proto) as object;
    trackObject(instance);
    const state = createState(callee.functionId, argv, instance, callee.env, {
      brand: handleBrands.get(callee),
      homeObject: handleHomes.get(callee),
      isConstruct: true,
      constructInstance: instance,
      newTargetProto: proto,
      newTarget,
      callee,
    });
    return finishSync(state, runState(state));
  };

  const startAsync = (
    fid: number,
    argv: readonly unknown[],
    thisValue: unknown,
    env: Env | undefined,
    opts: FrameOptions = {},
  ): Promise<unknown> => {
    const state = createState(fid, argv, thisValue, env, opts);
    const driver = runState(state);
    return new Promise<unknown>((resolve, reject) => {
      const step = (mode: "next" | "throw", arg: unknown): void => {
        let result: IteratorResult<Suspension, unknown>;
        try {
          result = mode === "throw" ? driver.throw(arg) : driver.next(arg);
        } catch (error) {
          reject(error);
          return;
        }
        if (result.done) {
          resolve(result.value);
          return;
        }
        const susp = result.value;
        if (susp.kind === "await") {
          awaitSettle(
            susp.value,
            (value) => step("next", value),
            (error) => step("throw", error),
          );
          return;
        }
        if (susp.kind === "prologue") {
          step("next", undefined);
          return;
        }
        reject(new Error("Byteveil VM: unexpected yield in async function"));
      };
      step("next", undefined);
    });
  };

  const ensureGeneratorPrototype = (
    handle: RegHandle,
    isAsyncGen: boolean,
  ): object => {
    const proto = (handle as RegHandle & { prototype?: object }).prototype;
    if (isObjectLike(proto)) return proto;

    // 函数自身的 prototype 被改成非对象时，实例改用内在 %GeneratorPrototype%。
    return isAsyncGen ? ASYNC_GENERATOR_OBJECT_PROTO : GENERATOR_OBJECT_PROTO;
  };

  const closeGeneratorDriver = (driver: RegDriving): void => {
    try {
      driver.return(undefined);
    } catch {
      // 放弃已暂停的驱动时忽略关闭阶段异常。
    }
  };

  const createGeneratorObject = (
    callee: RegHandle,
    argv: readonly unknown[],
    thisValue: unknown,
    isAsyncGen: boolean,
  ): object => {
    const state = createState(callee.functionId, argv, thisValue, callee.env, {
      brand: handleBrands.get(callee),
      homeObject: handleHomes.get(callee),
      callee,
    });
    const driver = runState(state);

    // prologue（参数初始化）在创建生成器对象时同步执行。
    const init: IteratorResult<Suspension, unknown> = driver.next();
    let done = false;
    const proto = ensureGeneratorPrototype(callee, isAsyncGen);
    const gen = Object.create(proto) as Record<PropertyKey, unknown>;
    let suspendedAtPrologue = !init.done && init.value.kind === "prologue";
    if (init.done) {
      done = true;
    }
    if (!isAsyncGen) {
      const stepSync = (
        mode: "next" | "throw" | "return",
        arg: unknown,
      ): IteratorResult<unknown, unknown> => {
        if (mode === "return" && suspendedAtPrologue) {
          suspendedAtPrologue = false;
          done = true;
          closeGeneratorDriver(driver);
          return { value: arg, done: true };
        }
        let result: IteratorResult<Suspension, unknown>;
        try {
          if (mode === "throw") result = driver.throw(arg);
          else if (suspendedAtPrologue) {
            suspendedAtPrologue = false;
            result = driver.next(undefined);
          } else if (mode === "return") {
            // 送入完成信号，让 VM 从挂起点按 finally 展开后返回。
            result = driver.next(new ReturnSignal(arg));
          } else result = driver.next(arg);
        } catch (error) {
          done = true;
          if (error instanceof ReturnSignal) {
            return { value: error.value, done: true };
          }
          throw error;
        }
        if (result.done) {
          done = true;
          return { value: result.value, done: true };
        }
        if (result.value.kind === "yield") {
          if (result.value.delegateResult !== undefined) {
            return result.value.delegateResult as IteratorResult<
              unknown,
              unknown
            >;
          }
          return { value: result.value.value, done: false };
        }
        if (result.value.kind === "await") {
          throw new Error("Byteveil VM: await in synchronous generator");
        }
        if (result.value.kind === "prologue") {
          suspendedAtPrologue = false;
          return stepSync("next", undefined);
        }
        throw new Error("Byteveil VM: invalid generator suspension");
      };
      gen.next = (arg?: unknown) => {
        if (done) return { value: undefined, done: true };
        return stepSync("next", arg);
      };
      gen.throw = (err?: unknown) => {
        if (done) throw err;
        if (suspendedAtPrologue) {
          done = true;
          throw err;
        }
        return stepSync("throw", err);
      };
      gen.return = (arg?: unknown) => {
        if (done) return { value: arg, done: true };
        return stepSync("return", arg);
      };
      gen[Symbol.iterator] = () => gen;
    } else {
      let executing = false;
      const taskQueue: Array<{
        mode: "next" | "throw" | "return";
        arg: unknown;
        resolve: (value: unknown) => void;
        reject: (reason?: unknown) => void;
        defer: boolean;
      }> = [];

      const drainQueue = (): void => {
        if (taskQueue.length === 0) {
          executing = false;
          return;
        }
        const next = taskQueue.shift()!;
        executing = true;
        executeTask(next);
      };
      const executeTask = (task: {
        mode: "next" | "throw" | "return";
        arg: unknown;
        resolve: (value: unknown) => void;
        reject: (reason?: unknown) => void;
        defer: boolean;
      }): void => {
        const mode = task.mode;
        const arg = task.arg;

        const resolve = (value: unknown): void => {
          task.resolve(value);
          executing = false;
          drainQueue();
        };

        const reject = (reason?: unknown): void => {
          task.reject(reason);
          executing = false;
          drainQueue();
        };
        if (done) {
          if (mode === "throw") {
            reject(arg);
            return;
          }
          if (mode === "return") {
            if (task.defer) {
              Promise.resolve().then(() => {
                awaitSettle(
                  arg,
                  (value) => resolve({ value, done: true }),
                  (error) => reject(error),
                );
              });
              return;
            }
            awaitSettle(
              arg,
              (value) => resolve({ value, done: true }),
              (error) => reject(error),
            );
            return;
          }
          resolve({ value: undefined, done: true });
          return;
        }
        if (mode === "return") {
          if (task.defer) {
            Promise.resolve().then(() => {
              if (done) {
                awaitSettle(
                  arg,
                  (value) => resolve({ value, done: true }),
                  (error) => reject(error),
                );
                return;
              }
              if (suspendedAtPrologue) {
                awaitSettle(
                  arg,
                  (awaited) => {
                    suspendedAtPrologue = false;
                    done = true;
                    closeGeneratorDriver(driver);
                    resolve({ value: awaited, done: true });
                  },
                  (error) => {
                    done = true;
                    reject(error);
                  },
                );
                return;
              }
              pumpInto(resolve, reject, "return", arg);
            });
            return;
          }
          if (done) {
            awaitSettle(
              arg,
              (value) => resolve({ value, done: true }),
              (error) => reject(error),
            );
            return;
          }
          if (suspendedAtPrologue) {
            awaitSettle(
              arg,
              (awaited) => {
                suspendedAtPrologue = false;
                done = true;
                closeGeneratorDriver(driver);
                resolve({ value: awaited, done: true });
              },
              (error) => {
                done = true;
                reject(error);
              },
            );
            return;
          }
          pumpInto(resolve, reject, "return", arg);
          return;
        }
        pumpInto(resolve, reject, mode, arg);
      };

      const stepAsync = (
        mode: "next" | "throw" | "return",
        arg: unknown,
      ): Promise<unknown> => {
        if (done) {
          if (mode === "throw") return Promise.reject(arg);
          if (mode === "return") {
            return new Promise<unknown>((resolve, reject) => {
              Promise.resolve().then(() => {
                awaitSettle(
                  arg,
                  (value) => resolve({ value, done: true }),
                  (error) => reject(error),
                );
              });
            });
          }
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<unknown>((resolve, reject) => {
          const task = { mode, arg, resolve, reject, defer: !executing };
          if (executing) {
            taskQueue.push(task);
            return;
          }
          executing = true;
          executeTask(task);
        });
      };

      const pumpInto = (
        resolve: (value: unknown) => void,
        reject: (reason?: unknown) => void,
        resumeMode: "next" | "throw" | "return",
        value: unknown,
      ): void => {
        const pump = (
          mode: "next" | "throw" | "return",
          arg: unknown,
        ): void => {
          let result: IteratorResult<Suspension, unknown>;
          try {
            if (mode === "throw") result = driver.throw(arg);
            else if (suspendedAtPrologue) {
              suspendedAtPrologue = false;
              result = driver.next(undefined);
            } else if (mode === "return") {
              result = driver.next(new ReturnSignal(arg));
            } else result = driver.next(arg);
          } catch (error) {
            done = true;
            if (error instanceof ReturnSignal) {
              awaitSettle(
                error.value,
                (v) => resolve({ value: v, done: true }),
                (e) => reject(e),
              );
              return;
            } else {
              reject(error);
            }
            return;
          }
          if (result.done) {
            done = true;
            resolve({ value: result.value, done: true });
            return;
          }
          const susp = result.value;
          if (susp.kind === "await") {
            awaitSettle(
              susp.value,
              (v) => pump("next", v),
              (e) => pump("throw", e),
            );
            return;
          }
          if (susp.kind === "prologue") {
            suspendedAtPrologue = false;
            pump("next", undefined);
            return;
          }
          if (susp.delegateResult !== undefined) {
            if (susp.delegateAwait) {
              awaitSettle(
                susp.value,
                (awaited) => resolve({ value: awaited, done: false }),
                (error) => {
                  const fr = state.frames[state.frames.length - 1];
                  if (fr)
                    (fr as { __awaitRejected?: boolean }).__awaitRejected =
                      true;
                  pump("throw", error);
                },
              );
              return;
            }

            // 异步迭代器的 yield* 透明委托：不额外 await 内层产出值。
            resolve({ value: susp.value, done: false });
            return;
          }
          awaitSettle(
            susp.value,
            (awaited) => resolve({ value: awaited, done: false }),
            (error) => pump("throw", error),
          );
          return;
        };
        pump(resumeMode, value);
      };
      gen.next = (arg?: unknown) => stepAsync("next", arg);
      gen.throw = (err?: unknown) => stepAsync("throw", err);
      gen.return = (arg?: unknown) => stepAsync("return", arg);
      gen[Symbol.asyncIterator] = () => gen;
    }
    return gen;
  };

  /** 以宿主调用约定调用任意值：寄存器句柄展开成同一份调用 / 生成器 / 异步分派。 */
  const callValue = (
    rawCallee: unknown,
    thisArg: unknown,
    argv: unknown[],
  ): unknown => {
    const callee = resolveExternalHandle(rawCallee);
    if (isRegHandle(callee)) {
      const meta = module.functions[callee.functionId];
      const flags = meta?.flags ?? 0;
      const isAsync = (flags & 1) !== 0;
      const isGenerator = (flags & 4) !== 0;
      if (isGenerator) {
        return createGeneratorObject(callee, argv, thisArg, isAsync);
      }
      if (isAsync) {
        return startAsync(callee.functionId, argv, thisArg, callee.env, {
          brand: handleBrands.get(callee),
          homeObject: handleHomes.get(callee),
          thisBox: handleThisBoxes.get(callee),
          superBox: handleSuperBoxes.get(callee),
          callee,
        });
      }
      const state = createState(callee.functionId, argv, thisArg, callee.env, {
        brand: handleBrands.get(callee),
        homeObject: handleHomes.get(callee),
        thisBox: handleThisBoxes.get(callee),
        superBox: handleSuperBoxes.get(callee),
        callee,
      });
      return finishSync(state, runState(state));
    }
    if (typeof callee === "function") {
      assertNoDynamicCode(callee);
      return Reflect.apply(
        callee as (...a: unknown[]) => unknown,
        thisArg,
        argv,
      );
    }
    throw new TypeError(`${String(callee)} is not a function`);
  };

  const invokeHandleMeta = (
    callee: RegHandle,
    argv: unknown[],
    thisArg: unknown,
    frame: Frame,
    rd: number,
    state: ExecState,
    functionId: number,
    flags: number,
    env: Env | undefined,
    brand: unknown,
    home: unknown,
  ): void => {
    const isAsync = (flags & 1) !== 0;
    const isGenerator = (flags & 4) !== 0;
    if (isGenerator) {
      frame.regs[rd] = createGeneratorObject(callee, argv, thisArg, isAsync);
      return;
    }
    if (isAsync) {
      frame.regs[rd] = startAsync(functionId, argv, thisArg, env, {
        brand,
        homeObject: home,
        thisBox: handleThisBoxes.get(callee),
        superBox: handleSuperBoxes.get(callee),
        callee,
      });
      return;
    }
    frame.pendingDest = rd;
    state.frames[state.frames.length] = makeFrame(
      functionId,
      argv,
      thisArg,
      env,
      {
        brand,
        homeObject: home,
        thisBox: handleThisBoxes.get(callee),
        superBox: handleSuperBoxes.get(callee),
        callee,
      },
    );
  };

  const rootMeta = module.functions[functionId];
  const rootFlags = rootMeta?.flags ?? 0;
  const rootIsAsync = (rootFlags & 1) !== 0;
  const rootIsGenerator = (rootFlags & 4) !== 0;

  return (args, thisArg) => {
    currentGlobals = globals;
    handleEpoch = 0;
    handles.clear();
    handleBrands.delete(rootHandle);
    handleHomes.delete(rootHandle);
    handleSuperBoxes.delete(rootHandle);
    handleThisBoxes.delete(rootHandle);
    nonConstructableHandles.delete(rootHandle);
    const ownedArgs = createBareArray<unknown>(args.length);
    for (let i = 0; i < args.length; i++) ownedArgs[i] = args[i];
    const resolvedThisArg = thisArg === undefined ? options.thisArg : thisArg;
    if (rootIsGenerator) {
      return createGeneratorObject(
        rootHandle,
        ownedArgs,
        resolvedThisArg,
        rootIsAsync,
      );
    }
    if (rootIsAsync) {
      return startAsync(functionId, ownedArgs, resolvedThisArg, undefined, {
        callee: rootHandle,
      });
    }

    const rootState = createState(
      functionId,
      ownedArgs,
      resolvedThisArg,
      undefined,
      {
        callee: rootHandle,
      },
    );
    if (rootIsAsync || rootIsGenerator) {
      return finishSync(rootState, runState(rootState));
    }
    return runStateSync(rootState);
  };
}

export function executeRegModule(
  module: RegModule,
  functionId = 0,
  args: readonly unknown[] = [],
  options: ExecuteRegOptions = {},
): unknown {
  const globals = (options.globals ?? globalThis) as object;
  const feedback = options.feedbackVector ?? getModuleFeedbackVector(module);
  const recordBinaryFeedback = options.recordBinaryFeedback !== false;
  const importMeta = options.importMeta;
  const importFn = options.importFn;

  if (importMeta !== undefined) {
    let entries = regEngines.get(module);
    if (entries === undefined) {
      entries = createBareArray();
      regEngines.set(module, entries);
    }
    let entry = Array.prototype.find.call(
      entries,
      (candidate) =>
        candidate.functionId === functionId &&
        candidate.globals === globals &&
        candidate.feedback === feedback &&
        candidate.importMeta === importMeta &&
        candidate.importFn === importFn &&
        candidate.recordBinaryFeedback === recordBinaryFeedback,
    );
    if (entry === undefined) {
      entry = {
        functionId,
        globals,
        feedback,
        importMeta,
        importFn,
        recordBinaryFeedback,
        run: createRegEngine(module, functionId, {
          globals,
          feedbackVector: feedback,
          importMeta,
          importFn,
          recordBinaryFeedback,
        }),
      };
      Array.prototype.push.call(entries, entry);
    }
    return entry.run(args, options.thisArg);
  }
  const freshEngine = createRegEngine(module, functionId, {
    globals,
    feedbackVector: feedback,
    importMeta: {},
    importFn,
    recordBinaryFeedback,
  });
  return freshEngine(args, options.thisArg);
}
