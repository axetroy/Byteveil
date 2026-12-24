/**
 * 方法 / 访问器 / super 特性处理器。
 *
 * 这些 Opcode 仅在定义 `class`（方法、访问器、字段）或对象字面量方法中使用
 * `super` 时才会发射。拆出后，仅使用普通对象字面量与函数的产物可摇树剔除它们。
 *
 * `SUPER_CALL`（73）需要创建帧，仍留在核心解释器中；`LOAD_DYNAMIC_HOME_OBJECT`（80）
 * 只是压入一个标记，亦留在核心。
 */

import {
  functionNameFromKey,
  isClassHandle,
  stPop,
  stPush,
  toPropertyKey,
} from "../../helpers.js";
import type { OpcodeHandler, Value } from "../../types.js";

/** Opcode → 处理器（对应核心解释器 switch 中移除的方法相关分支）。 */
export const methodsFeatureHandlers: Record<number, OpcodeHandler> = {
  103: (ctx) => {
    const { frame } = ctx;
    // 派生构造器中 super() 调用前 this 未初始化：抛 ReferenceError。
    if (frame.derived && frame.constructResult === undefined) {
      throw new ReferenceError(
        "Byteveil VM: super property access before super() in derived constructor",
      );
    }
  },
  102: (ctx) => {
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
    const propKey102 = toPropertyKey(key);
    const ok102 = Reflect.set(Object(home), propKey102, value, frame.thisValue);
    if (!ok102 && frame.strict) {
      throw new TypeError(
        "Cannot assign to read only property " +
          String(propKey102) +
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
  93: (ctx) => {
    const { frame } = ctx;
    const brand93 = frame.brand;
    if (
      brand93 !== undefined &&
      brand93 !== null &&
      (typeof brand93 === "object" || typeof brand93 === "function")
    ) {
      const dynamicBase = Reflect.getPrototypeOf(brand93);
      if (isClassHandle(brand93) || dynamicBase === frame.homeObject) {
        stPush(frame, dynamicBase);
        return;
      }
    }
    stPush(frame, frame.homeObject);
  },
  // MAKE_METHOD：以 home 创建方法句柄。
  94: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const f94 = r.readOperand();
    let home94 = stPop(frame);
    if (home94 === rt.__byteveilDynamicHome) {
      home94 = function (thisArg: Value) {
        return Object.getPrototypeOf(thisArg);
      };
      home94.__byteveilDynamicHome = true;
    }
    stPush(frame, rt.makeMethod(f94, frame.environment, home94));
  },
  // MAKE_NAMED_METHOD：计算键方法创建时直接带最终名称，省去创建后再改名。
  // 操作数：functionId、键槽位、前缀码（0 普通 / 1 get / 2 set）。
  313: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const fnId = r.readOperand();
    const keySlot = r.readOperand();
    const prefix = r.readOperand();
    const keyCell = frame.environment[keySlot]!;
    if (!keyCell.initialized) {
      throw new ReferenceError(
        "Byteveil VM: cannot access binding before initialization",
      );
    }
    let home = stPop(frame);
    if (home === rt.__byteveilDynamicHome) {
      home = function (thisArg: Value) {
        return Object.getPrototypeOf(thisArg);
      };
      home.__byteveilDynamicHome = true;
    }
    stPush(
      frame,
      rt.makeMethod(
        fnId,
        frame.environment,
        home,
        undefined,
        functionNameFromKey(keyCell.value, prefix),
      ),
    );
  },
  // MAKE_OBJECT_METHOD：单属性计算键方法字面量 `{ [key]() {} }`。
  // 栈 [key, home] → [object]；一次完成键转换、命名方法创建与对象拼装。
  316: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const fnId = r.readOperand();
    let home = stPop(frame);
    const rawKey = stPop(frame);
    if (home === rt.__byteveilDynamicHome) {
      home = function (thisArg: Value) {
        return Object.getPrototypeOf(thisArg);
      };
      home.__byteveilDynamicHome = true;
    }
    const key = toPropertyKey(rawKey);
    const method = rt.makeMethod(
      fnId,
      frame.environment,
      home,
      undefined,
      functionNameFromKey(key, 0),
    );
    stPush(frame, { [key]: method });
  },
  // GET_PROTOTYPE：取对象的原型。
  28: (ctx) => {
    const { frame } = ctx;
    const o28 = stPop(frame);
    stPush(frame, Object.getPrototypeOf(Object(o28)));
  },
  // SUPER_GET：以 this 为接收者读 super 属性。
  99: (ctx) => {
    const { frame } = ctx;
    const k99 = stPop(frame);
    const h99 = stPop(frame);
    if (h99 === null || h99 === undefined) {
      throw new TypeError("Byteveil VM: cannot read super property of null");
    }
    // 派生构造器中 super() 调用前 this 未初始化：constructResult 为 undefined
    // 即表示 this 尚未绑定（MakeSuperPropertyReference → GetThisBinding 抛 ReferenceError）。
    if (frame.derived && frame.constructResult === undefined) {
      throw new ReferenceError(
        "Byteveil VM: super property access before super() in derived constructor",
      );
    }
    stPush(frame, Reflect.get(Object(h99), k99, frame.thisValue));
  },
  // MAKE_ACCESSOR：以 home 创建访问器函数句柄。
  100: (ctx) => {
    const { rt, frame, reader: r } = ctx;
    const fn100 = r.readOperand();
    let h100 = stPop(frame);
    if (h100 === rt.__byteveilDynamicHome) {
      h100 = function (thisArg: Value) {
        return Object.getPrototypeOf(thisArg);
      };
      h100.__byteveilDynamicHome = true;
    }
    // 访问器同样是非构造器（无 prototype），与方法一致创建。
    stPush(frame, rt.makeMethod(fn100, frame.environment, h100));
  },
  // DEFINE_FIELD：以 defineProperty 写入字段（类字段 / 静态字段）。
  30: (ctx) => {
    const { frame } = ctx;
    const v30 = stPop(frame);
    const k30 = stPop(frame);
    const o30 = stPop(frame);
    Object.defineProperty(Object(o30), k30, {
      value: v30,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  },
  // SET_PROTOTYPE_LITERAL：对象字面量 `__proto__: v`。只有对象或 null 才设置原型，
  // 其他原始值被忽略（也不会创建同名自有属性）。
  33: (ctx) => {
    const { frame } = ctx;
    const pv = stPop(frame);
    const po = stPop(frame);
    if (pv === null || typeof pv === "object" || typeof pv === "function") {
      Object.setPrototypeOf(Object(po), pv as object | null);
    }
  },
};
