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
      out.push(source[i]);
    }
  }
  return out;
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
  /\b(?:implements|interface|let|package|private|protected|public|static|yield)\b/;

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
