/* eslint-disable prefer-rest-params, @typescript-eslint/no-unsafe-function-type */
/**
 * 类构造器句柄：把类定义求值成运行时可构造的函数。
 */

import type { EnvironmentRecord } from "../../../frame.js";
import { isDerivedReturn } from "../../completion.js";
import { NO_BRAND, NO_NAME, addBrand, copyArgs } from "../../helpers.js";
import { createClassScope, registerClassScope } from "./private.js";
import {
  CLASS_META,
  type ClassHandle,
  type ClassMeta,
  type RuntimeLike,
  type Value,
} from "../../types.js";

/**
 * 把类定义求值结果包装成可构造的函数。
 *
 * 实例私有品牌就是原型对象本身（静态侧是类句柄），两者都由本次求值创建，
 * 因此它们在私有名作用域里也代表「这一次类求值」；`enclosingBrand` 是类定义
 * 所在帧的品牌，用来接上词法外层类的私有名可见性。
 *
 * `noBrand` 为 true 时类子树无私有名 / super / 动态计算键，跳过实例与类句柄
 * 的品牌登记和私有名作用域登记，减少每次构造的 WeakMap 写入。
 */
export function buildClass(
  rt: RuntimeLike,
  proto: object,
  ctor: number,
  superCtor: Value,
  ctorEnv: EnvironmentRecord | undefined,
  enclosingBrand: Value,
  noBrand = false,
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
        noBrand ? NO_BRAND : proto,
      );
      // 派生构造器以非 undefined 原始值完成：由构造边界抛 TypeError（不可被体内捕获）。
      if (isDerivedReturn(result)) {
        throw new TypeError(
          "Byteveil VM: derived constructor may only return an object or undefined",
        );
      }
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
      if (!noBrand) addBrand(result, proto);
      return result;
    }
    const instance = this instanceof C ? this : Object.create(proto);
    if (!noBrand) addBrand(instance, proto);
    return instance;
  };
  Object.defineProperty(C, "prototype", { value: proto, writable: false });
  // 类构造器的 length = 构造器的形参个数（首个默认 / rest 之前）。
  if (ctor !== NO_NAME) {
    const ctorMeta = rt.module.functions[ctor];
    if (ctorMeta) {
      Object.defineProperty(C, "length", {
        value: ctorMeta.length,
        configurable: true,
      });
    }
  }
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
  CLASS_META.set(C, { ctor, ctorEnv, superCtor, noBrand } satisfies ClassMeta);
  if (!noBrand) {
    // 私有名作用域：原型与类句柄同属这一次求值，父作用域来自词法外层类。
    const scope = createClassScope(enclosingBrand, proto);
    registerClassScope(C, scope);
  }
  if (superCtor !== undefined && superCtor !== null) {
    Object.setPrototypeOf(C, superCtor as object);
  }
  if (!noBrand) {
    // 静态私有方法品牌：类句柄以自身为品牌。
    addBrand(C, C);
  }
  return C as unknown as ClassHandle;
}
