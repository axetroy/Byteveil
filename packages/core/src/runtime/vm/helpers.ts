/* eslint-disable @typescript-eslint/no-explicit-any, eqeqeq */
/**
 * 运行时内部辅助：栈操作、类型判断、私有品牌、宿主调用与查找。
 */

export const NO_NAME = 4294967295;

export function pop(stack: any) {
  if (stack.length === 0) {
    throw new Error("Byteveil VM: operand stack underflow");
  }
  return stack.pop();
}
// 内部复制实参：不能用 Array.from —— 它会读取元素的 Symbol.iterator，
// 用户覆盖 Array.prototype[Symbol.iterator] 时会把 VM 自身拖入递归。

export function copyArgs(source: any) {
  const out = [];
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

export function toPropertyKey(value: any) {
  if (typeof value === "symbol") {
    return value;
  }
  return Reflect.ownKeys(Object.defineProperty({}, value, { value: 0 }))[0];
}

export function isHandle(v: any) {
  return (
    v != null &&
    (typeof v === "function" || typeof v === "object") &&
    v.__byteveilVM === true
  );
}
// 私有品牌映射：对象（实例 / 类句柄）→ 品牌列表。

export const brands = new WeakMap();

export function hasBrand(target: any, brand: any) {
  if (
    target === null ||
    (typeof target !== "object" && typeof target !== "function")
  ) {
    return false;
  }
  if (brand === undefined) {
    return true;
  }
  const list = brands.get(target);
  return !!list && list.indexOf(brand) !== -1;
}

export function addBrand(target: any, brand: any) {
  if (
    target === null ||
    brand === undefined ||
    (typeof target !== "object" && typeof target !== "function")
  ) {
    return;
  }
  const list = brands.get(target);
  if (!list) {
    brands.set(target, [brand]);
  } else if (list.indexOf(brand) === -1) {
    list.push(brand);
  } else {
    throw new TypeError(
      "Byteveil VM: private method or accessor already installed",
    );
  }
}

export function isClassHandle(v: any) {
  return (
    (typeof v === "function" || typeof v === "object") &&
    v !== null &&
    v.__byteveilClass === true
  );
}

export const STRICT_RESERVED_RE =
  /\b(?:implements|interface|let|package|private|protected|public|static|yield)\b/;

export const STRICT_EVAL_ARGS_RE = /\b(?:eval|arguments)\s*=/;

export function checkStrictEval(code: any) {
  if (typeof code !== "string") {
    return;
  }
  if (STRICT_RESERVED_RE.test(code) || STRICT_EVAL_ARGS_RE.test(code)) {
    throw new SyntaxError("Invalid or unexpected token");
  }
}

export function callHost(fn: any, thisArg: any, args: any) {
  if (typeof fn !== "function") {
    throw new TypeError("Byteveil VM: attempt to call a non-function value");
  }
  return Reflect.apply(fn, thisArg, args);
}

export function resolveCell(frame: any, depth: any, index: any) {
  let env = frame.environment;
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

export function findHandler(module: any, functionId: any, ip: any) {
  for (let i = 0; i < module.exceptions.length; i++) {
    const e = module.exceptions[i];
    if (e.functionId === functionId && ip >= e.start && ip < e.end) {
      return e;
    }
  }
  return undefined;
}

export function isAsync(module: any, fid: any) {
  const fn = module.functions[fid];
  return !!fn && (fn.flags & 1) !== 0;
}

export function isGenerator(module: any, fid: any) {
  const fn = module.functions[fid];
  return !!fn && (fn.flags & 4) !== 0;
}
