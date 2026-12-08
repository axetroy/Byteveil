/* eslint-disable eqeqeq */
/**
 * 运行时内部辅助：栈操作、类型判断、私有品牌、宿主调用与查找。
 */

import type { BytecodeModule } from "../../backend/bytecode/container.js";
import type { Cell, EnvironmentRecord } from "../frame.js";
import { CLASS_META } from "./types.js";
import type { Value, FunctionHandle, ClassHandle, VMFrame } from "./types.js";

export const NO_NAME = 4294967295;

/** 弹出栈顶（未知类型则报栈下溢）。 */
export function pop(stack: Value[]): Value {
  if (stack.length === 0) {
    throw new Error("Byteveil VM: operand stack underflow");
  }
  return stack.pop();
}

// 内部复制实参：不能用 Array.from —— 它会读取元素的 Symbol.iterator，
// 用户覆盖 Array.prototype[Symbol.iterator] 时会把 VM 自身拖入递归。
export function copyArgs(source: ArrayLike<Value> | null | undefined): Value[] {
  const out: Value[] = [];
  if (source != null) {
    const n = source.length >>> 0;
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
  }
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
 * 创建符合规范的 arguments 对象。不能用数组代替：arguments 的原型是
 * Object.prototype，索引属性必须用 DefineOwnProperty 安装，否则会触发
 * Object.prototype 上的同名 setter；strict 下 callee 还是抛错的访问器。
 */
/**
 * for-in 的键快照：先自身、再逐级原型，跳过已出现的同名键（即使被遮蔽的
 * 属性不可枚举也不会在原型链上重现）。null / undefined 按规范不抛错地跳过。
 */
export function forInKeys(value: Value): string[] {
  if (value === null || value === undefined) return [];
  const keys: string[] = [];
  const seen = new Set<string>();
  let current: object | null = Object(value);
  while (current !== null) {
    for (const key of Object.getOwnPropertyNames(current)) {
      if (seen.has(key)) continue;
      seen.add(key);
      const desc = Object.getOwnPropertyDescriptor(current, key);
      if (desc && desc.enumerable === true) keys.push(key);
    }
    current = Object.getPrototypeOf(current);
  }
  return keys;
}

export function makeArgumentsObject(args: Value[], strict: boolean): Value {
  const object: Record<PropertyKey, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    Object.defineProperty(object, String(i), {
      value: args[i],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  Object.defineProperty(object, "length", {
    value: args.length,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(object, Symbol.iterator, {
    value: Array.prototype[Symbol.iterator],
    writable: true,
    enumerable: false,
    configurable: true,
  });
  if (strict) {
    Object.defineProperty(object, "callee", {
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
  } else {
    Object.defineProperty(object, "callee", {
      value: argumentsCalleePlaceholder,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  return object;
}

// 按 ToPropertyKey 转换：Symbol 保留，其余交给宿主 defineProperty 做
// ToPrimitive(hint string) 与字符串化，完整保留规范抛错语义。
export function toPropertyKey(value: Value): PropertyKey {
  if (typeof value === "symbol") {
    return value;
  }
  return Reflect.ownKeys(
    Object.defineProperty({}, value as PropertyKey, { value: 0 }),
  )[0] as PropertyKey;
}

/** ToPrimitive(value, number)：优先 Symbol.toPrimitive，其次 valueOf / toString。 */
function toPrimitiveNumber(value: Value): Value {
  const exotic = (value as { [Symbol.toPrimitive]?: unknown })[
    Symbol.toPrimitive
  ];
  if (typeof exotic === "function") {
    return assertPrimitive(callHost(exotic, value, ["number"]));
  }
  for (const key of ["valueOf", "toString"] as const) {
    const fn = (value as Record<string, unknown>)[key];
    if (typeof fn === "function") {
      const result = callHost(fn, value, []);
      if (result === null || typeof result !== "object") {
        return result;
      }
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

export function isHandle(v: Value): v is FunctionHandle {
  return (
    v != null &&
    (typeof v === "function" || typeof v === "object") &&
    (v as { __byteveilVM?: unknown }).__byteveilVM === true
  );
}

// 私有品牌映射：对象（实例 / 类句柄）→ 品牌列表。
export const brands = new WeakMap<object, Value[]>();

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

export function addBrand(target: Value, brand: Value): void {
  if (
    target === null ||
    brand === undefined ||
    (typeof target !== "object" && typeof target !== "function")
  ) {
    return;
  }
  const obj = target as object;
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
    (v as Record<symbol, unknown>)[CLASS_META] !== undefined
  );
}

export const STRICT_RESERVED_RE =
  /\b(?:implements|interface|package|private|protected|public|static|yield)\b|\blet\b(?!\s+[A-Za-z_$[{])/;

export const STRICT_EVAL_ARGS_RE = /\b(?:eval|arguments)\s*=/;

export function checkStrictEval(code: Value): void {
  if (typeof code !== "string") {
    return;
  }
  if (STRICT_RESERVED_RE.test(code) || STRICT_EVAL_ARGS_RE.test(code)) {
    throw new SyntaxError("Invalid or unexpected token");
  }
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
    env = env ? env.parent : undefined;
    if (!env) {
      throw new Error("Byteveil VM: environment depth out of range: " + depth);
    }
  }
  const cell = env.cells[index];
  if (!cell) {
    throw new Error("Byteveil VM: cell index out of range: " + index);
  }
  return cell;
}

export function findHandler(
  module: BytecodeModule,
  functionId: number,
  ip: number,
  skipCatch = false,
): { handler: number } | undefined {
  for (let i = 0; i < module.exceptions.length; i++) {
    const e = module.exceptions[i]!;
    if (e.functionId === functionId && ip >= e.start && ip < e.end) {
      // 完成信号（如生成器 .return()）不能被 JS catch 捕获，只能进入
      // finally / 迭代器关闭等清理处理器。
      if (skipCatch && e.kind === "catch") continue;
      return e;
    }
  }
  return undefined;
}

export function isAsync(module: BytecodeModule, fid: number): boolean {
  const fn = module.functions[fid];
  return !!fn && (fn.flags & 1) !== 0;
}

export function isGenerator(module: BytecodeModule, fid: number): boolean {
  const fn = module.functions[fid];
  return !!fn && (fn.flags & 4) !== 0;
}
