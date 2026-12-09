/**
 * 方法 / 访问器 / super 特性处理器。
 *
 * 这些 Opcode 仅在定义 `class`（方法、访问器、字段）或对象字面量方法中使用
 * `super` 时才会发射。拆出后，仅使用普通对象字面量与函数的产物可摇树剔除它们。
 *
 * `SUPER_CALL`（73）需要创建帧，仍留在核心解释器中；`LOAD_DYNAMIC_HOME`（80）
 * 只是压入一个标记，亦留在核心。
 */

import { pop } from "../helpers.js";
import type { OpcodeHandler, Value } from "../types.js";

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
    const value = pop(frame.stack);
    const key = pop(frame.stack);
    const home = pop(frame.stack);
    if (frame.derived && frame.constructResult === undefined) {
      throw new ReferenceError(
        "Byteveil VM: super property access before super() in derived constructor",
      );
    }
    const ok98 = Reflect.set(Object(home), key, value, frame.thisValue);
    if (!ok98 && frame.strict) {
      throw new TypeError(
        "Cannot assign to read only property " +
          String(key) +
          " of " +
          typeof home,
      );
    }
  },
  // LOAD_HOME：压入当前方法的 home 对象（super 解析用）。
  62: (ctx) => {
    const { frame } = ctx;
    frame.stack.push(frame.homeObject);
  },
  // MAKE_METHOD：以 home 创建方法句柄。
  63: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const f63 = r.readOperand();
    let home63 = pop(frame.stack);
    if (home63 === rt.__byteveilDynamicHome) {
      home63 = function (thisArg: Value) {
        return Object.getPrototypeOf(thisArg);
      };
      home63.__byteveilDynamicHome = true;
    }
    frame.stack.push(rt.makeMethod(f63, frame.environment, home63));
  },
  // GET_PROTO：取对象的原型。
  64: (ctx) => {
    const { frame } = ctx;
    const o64 = pop(frame.stack);
    frame.stack.push(Object.getPrototypeOf(Object(o64)));
  },
  // SUPER_GET：以 this 为接收者读 super 属性。
  78: (ctx) => {
    const { frame } = ctx;
    const k78 = pop(frame.stack);
    const h78 = pop(frame.stack);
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
    frame.stack.push(Reflect.get(Object(h78), k78, frame.thisValue));
  },
  // MAKE_ACCESSOR：以 home 创建访问器函数句柄。
  79: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const fn79 = r.readOperand();
    let h79 = pop(frame.stack);
    if (h79 === rt.__byteveilDynamicHome) {
      h79 = function (thisArg: Value) {
        return Object.getPrototypeOf(thisArg);
      };
      h79.__byteveilDynamicHome = true;
    }
    // 访问器同样是非构造器（无 prototype），与方法一致创建。
    frame.stack.push(rt.makeMethod(fn79, frame.environment, h79));
  },
  // DEFINE_FIELD：以 defineProperty 写入字段（类字段 / 静态字段）。
  89: (ctx) => {
    const { frame } = ctx;
    const v89 = pop(frame.stack);
    const k89 = pop(frame.stack);
    const o89 = pop(frame.stack);
    Object.defineProperty(Object(o89), k89, {
      value: v89,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  },
  // SET_PROTO_LITERAL：对象字面量 `__proto__: v`。只有对象或 null 才设置原型，
  // 其他原始值被忽略（也不会创建同名自有属性）。
  119: (ctx) => {
    const { frame } = ctx;
    const pv = pop(frame.stack);
    const po = pop(frame.stack);
    if (pv === null || typeof pv === "object" || typeof pv === "function") {
      Object.setPrototypeOf(Object(po), pv as object | null);
    }
  },
};
