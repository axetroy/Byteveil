/**
 * 迭代器特性处理器。
 *
 * `GET_ITERATOR` / `ITERATOR_STEP` / `ITERATOR_CLOSE` / `ITERATOR_CLOSE_THROW`
 * 仅在源码使用 for-of / for-await / 展开 / 解构等需要迭代协议时发射。拆出后，
 * 不使用迭代协议的产物可只打包核心运行时。
 */

import { pop } from "../helpers.js";
import type { OpcodeHandler } from "../types.js";

/** Opcode → 处理器（对应核心解释器 switch 中移除的迭代器分支）。 */
export const iteratorFeatureHandlers: Record<number, OpcodeHandler> = {
  // GET_ITERATOR：取 [Symbol.iterator] 并调用，得到迭代器对象。
  81: (ctx) => {
    const { frame } = ctx;
    const v81 = pop(frame.stack);
    const m81 = Reflect.get(Object(v81), Symbol.iterator);
    frame.stack.push(Reflect.apply(m81, v81, []));
  },
  // ITERATOR_STEP：调用迭代器的 next()。
  82: (ctx) => {
    const { frame } = ctx;
    const it82 = pop(frame.stack);
    const nm82 = Reflect.get(Object(it82), "next");
    frame.stack.push(Reflect.apply(nm82, it82, []));
  },
  // ITERATOR_CLOSE：调用迭代器的 return() 关闭（无 return 时无操作）。
  83: (ctx) => {
    const { frame } = ctx;
    const it83 = pop(frame.stack);
    const rm83 = Reflect.get(Object(it83), "return");
    if (rm83 === undefined || rm83 === null) {
      return;
    }
    if (typeof rm83 !== "function") {
      throw new TypeError(
        "Byteveil VM: iterator return method is not callable",
      );
    }
    const rr83 = Reflect.apply(rm83, it83, []);
    if (
      rr83 === null ||
      (typeof rr83 !== "object" && typeof rr83 !== "function")
    ) {
      throw new TypeError(
        "Byteveil VM: iterator return method did not return an object",
      );
    }
  },
  // ITERATOR_CLOSE_THROW：抛错路径关闭迭代器（关闭过程中的错误被吞掉）。
  87: (ctx) => {
    const { frame } = ctx;
    const it87 = pop(frame.stack);
    try {
      const rm87 = Reflect.get(Object(it87), "return");
      if (rm87 !== undefined && rm87 !== null && typeof rm87 === "function") {
        Reflect.apply(rm87, it87, []);
      }
    } catch {
      // body 的 throw 优先，关闭过程中的错误被吞掉
    }
  },
};
