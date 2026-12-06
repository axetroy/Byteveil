/* eslint-disable prefer-rest-params, @typescript-eslint/no-unsafe-function-type */
/**
 * 类构造器句柄：把类定义求值成运行时可构造的函数。
 */

import type { EnvironmentRecord } from "../frame.js";
import { NO_NAME, addBrand, copyArgs } from "./helpers.js";
import type { ClassHandle, RuntimeLike, Value } from "./types.js";

export function buildClass(
  rt: RuntimeLike,
  proto: object,
  ctor: number,
  superCtor: Value,
  ctorEnv: EnvironmentRecord | undefined,
  brand: Value,
): ClassHandle {
  const C = function (this: Value) {
    // 类构造器禁止作为普通函数调用（不带 new），与原生 class 行为一致。
    if (new.target === undefined) {
      throw new TypeError("Class constructor cannot be invoked without 'new'");
    }
    // 以 new.target 构造实例：派生类 super() 时保持原型链与 new.target 传播。
    const newTarget = new.target || C;
    if (ctor !== NO_NAME) {
      const instance = this instanceof C ? this : Object.create(proto);
      const result = rt.callSync(
        ctor,
        ctorEnv,
        instance,
        copyArgs(arguments as unknown as ArrayLike<Value>),
        Object.getPrototypeOf(proto),
        newTarget,
        brand,
      );
      return (typeof result === "object" && result !== null) ||
        typeof result === "function"
        ? result
        : instance;
    }
    if (superCtor !== undefined) {
      const result = Reflect.construct(
        superCtor as Function,
        copyArgs(arguments as unknown as ArrayLike<Value>),
        newTarget,
      );
      addBrand(result, brand);
      return result;
    }
    const instance = this instanceof C ? this : Object.create(proto);
    addBrand(instance, brand);
    return instance;
  };
  Object.defineProperty(C, "prototype", { value: proto, writable: false });
  // 当原型上没有自有 constructor 属性，或只有预置的 undefined 占位时才设置
  // proto.constructor = C。这匹配原生行为，且属性顺序保持 constructor 在首位。
  const ctorDesc = Object.getOwnPropertyDescriptor(proto, "constructor");
  if (ctorDesc === undefined || ctorDesc.value === undefined) {
    Object.defineProperty(proto, "constructor", {
      value: C,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  Object.defineProperty(C, "__byteveilClass", { value: true });
  Object.defineProperty(C, "ctor", { value: ctor });
  Object.defineProperty(C, "ctorEnv", { value: ctorEnv });
  if (superCtor !== undefined && superCtor !== null) {
    Object.setPrototypeOf(C, superCtor as object);
  }
  Object.defineProperty(C, "superCtor", { value: superCtor });
  // 静态私有方法品牌：类句柄以自身为品牌。
  addBrand(C, C);
  return C as unknown as ClassHandle;
}
