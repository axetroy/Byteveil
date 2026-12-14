/**
 * 方法 / 访问器 / super 特性处理器。
 *
 * 这些 Opcode 仅在定义 `class`（方法、访问器、字段）或对象字面量方法中使用
 * `super` 时才会发射。拆出后，仅使用普通对象字面量与函数的产物可摇树剔除它们。
 *
 * `SUPER_CALL`（73）需要创建帧，仍留在核心解释器中；`LOAD_DYNAMIC_HOME_OBJECT`（80）
 * 只是压入一个标记，亦留在核心。
 */

import { isClassHandle, stPop, stPush, toPropertyKey } from "../../helpers.js";
import type { OpcodeHandler, Value } from "../../types.js";

/** Opcode → 处理器（对应核心解释器 switch 中移除的方法相关分支）。 */
export const methodsFeatureHandlers: Record<number, OpcodeHandler> = {
  101: (ctx) => {
    const { frame } = ctx;
    // 派生构造器中 super() 调用前 this 未初始化：抛 ReferenceError。
    if (frame.derived && frame.constructResult === undefined) {
      throw new ReferenceError(
        "Byteveil VM: super property access before super() in derived constructor",
      );
    }
  },
  98: (ctx) => {
    const { frame } = ctx;
    const value = stPop(frame);
    const key = stPop(frame);
    const home = stPop(frame);
    if (frame.derived && frame.constructResult === undefined) {
      throw new ReferenceError(
        "Byteveil VM: super property access before super() in derived constructor",
      );
    }
    // MakeSuperPropertyReference：基对象为 null 时 ToObject 抛 TypeError，
    // 而不是把写入静默丢弃或写到包装对象上。
    if (home === null || home === undefined) {
      throw new TypeError("Byteveil VM: cannot set super property on null");
    }
    // PutValue 顺序：先 ToObject(base)，再 ToPropertyKey(key)。简单赋值的键在
    // LHS 阶段只求值、不转换，转换点落在这里；复合赋值的键已转换，重复调用无副作用。
    const propKey98 = toPropertyKey(key);
    const ok98 = Reflect.set(Object(home), propKey98, value, frame.thisValue);
    if (!ok98 && frame.strict) {
      throw new TypeError(
        "Cannot assign to read only property " +
          String(propKey98) +
          " of " +
          typeof home,
      );
    }
  },
  // LOAD_HOME_OBJECT：压入当前方法的 super 基对象（GetSuperBase）。
  // 基对象必须现算：类方法句柄的品牌是声明时的原型 / 类句柄，`Object.setPrototypeOf`
  // 之后 super 的目标要立刻跟着变（为 null 时由 SUPER_GET / SUPER_SET 抛 TypeError）。
  // 对象字面量的方法用「动态 home」（按接收者取原型），品牌不是所属对象，仍用
  // 帧上的 homeObject。
  62: (ctx) => {
    const { frame } = ctx;
    const brand62 = frame.brand;
    if (
      brand62 !== undefined &&
      brand62 !== null &&
      (typeof brand62 === "object" || typeof brand62 === "function")
    ) {
      const dynamicBase = Reflect.getPrototypeOf(brand62);
      if (isClassHandle(brand62) || dynamicBase === frame.homeObject) {
        stPush(frame, dynamicBase);
        return;
      }
    }
    stPush(frame, frame.homeObject);
  },
  // MAKE_METHOD：以 home 创建方法句柄。
  63: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const f63 = r.readOperand();
    let home63 = stPop(frame);
    if (home63 === rt.__byteveilDynamicHome) {
      home63 = function (thisArg: Value) {
        return Object.getPrototypeOf(thisArg);
      };
      home63.__byteveilDynamicHome = true;
    }
    stPush(frame, rt.makeMethod(f63, frame.environment, home63));
  },
  // GET_PROTOTYPE：取对象的原型。
  64: (ctx) => {
    const { frame } = ctx;
    const o64 = stPop(frame);
    stPush(frame, Object.getPrototypeOf(Object(o64)));
  },
  // SUPER_GET：以 this 为接收者读 super 属性。
  78: (ctx) => {
    const { frame } = ctx;
    const k78 = stPop(frame);
    const h78 = stPop(frame);
    if (h78 === null || h78 === undefined) {
      throw new TypeError("Byteveil VM: cannot read super property of null");
    }
    // 派生构造器中 super() 调用前 this 未初始化：constructResult 为 undefined
    // 即表示 this 尚未绑定（MakeSuperPropertyReference → GetThisBinding 抛 ReferenceError）。
    if (frame.derived && frame.constructResult === undefined) {
      throw new ReferenceError(
        "Byteveil VM: super property access before super() in derived constructor",
      );
    }
    stPush(frame, Reflect.get(Object(h78), k78, frame.thisValue));
  },
  // MAKE_ACCESSOR：以 home 创建访问器函数句柄。
  79: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const fn79 = r.readOperand();
    let h79 = stPop(frame);
    if (h79 === rt.__byteveilDynamicHome) {
      h79 = function (thisArg: Value) {
        return Object.getPrototypeOf(thisArg);
      };
      h79.__byteveilDynamicHome = true;
    }
    // 访问器同样是非构造器（无 prototype），与方法一致创建。
    stPush(frame, rt.makeMethod(fn79, frame.environment, h79));
  },
  // DEFINE_FIELD：以 defineProperty 写入字段（类字段 / 静态字段）。
  89: (ctx) => {
    const { frame } = ctx;
    const v89 = stPop(frame);
    const k89 = stPop(frame);
    const o89 = stPop(frame);
    Object.defineProperty(Object(o89), k89, {
      value: v89,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  },
  // SET_PROTOTYPE_LITERAL：对象字面量 `__proto__: v`。只有对象或 null 才设置原型，
  // 其他原始值被忽略（也不会创建同名自有属性）。
  119: (ctx) => {
    const { frame } = ctx;
    const pv = stPop(frame);
    const po = stPop(frame);
    if (pv === null || typeof pv === "object" || typeof pv === "function") {
      Object.setPrototypeOf(Object(po), pv as object | null);
    }
  },
};
