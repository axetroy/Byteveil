/**
 * 迭代器特性处理器。
 *
 * `GET_ITERATOR` / `ITERATOR_STEP` / `ITERATOR_CLOSE` / `ITERATOR_CLOSE_THROW`
 * 仅在源码使用 for-of / for-await / 展开 / 解构等需要迭代协议时发射。拆出后，
 * 不使用迭代协议的产物可只打包核心运行时。
 */

import { ReturnSignal } from "../../completion.js";
import { stPop, stPush } from "../../helpers.js";
import type { OpcodeHandler, Value } from "../../types.js";
import { makeAsyncFromSyncIterator } from "./async-from-sync.js";

/** 模块加载时定型的内建数组迭代器：用户篡改 Array.prototype 后不再相等。 */
const ARRAY_ITERATOR = Array.prototype[Symbol.iterator];
/** 快速路径标记：内部对象带此自有键，不会被用户代码观察到。 */
const FAST_ITER = Symbol("byteveil.fastIterator");
interface FastIter {
  [FAST_ITER]: true;
  arr: readonly Value[];
  idx: number;
}

/** Opcode → 处理器（对应核心解释器 switch 中移除的迭代器分支）。 */
export const iteratorFeatureHandlers: Record<number, OpcodeHandler> = {
  // GET_ITERATOR：取 [Symbol.iterator] 并调用，得到迭代器对象。
  // 原生数组且 Symbol.iterator 未被篡改时走内部快速路径，跳过迭代器对象分配
  // 与逐元素的 Reflect.apply(next)（for-of 数组场景的最大热点）。
  81: (ctx) => {
    const { frame } = ctx;
    const v81 = stPop(frame);
    const m81 = Reflect.get(Object(v81), Symbol.iterator);
    if (Array.isArray(v81) && m81 === ARRAY_ITERATOR) {
      stPush(frame, { [FAST_ITER]: true, arr: v81, idx: 0 } satisfies FastIter);
      return;
    }
    stPush(frame, Reflect.apply(m81, v81, []));
  },
  // ITERATOR_STEP：调用迭代器的 next()。
  // 快速路径直接按下标取值，语义与内建数组迭代器一致（稀疏数组的空洞为
  // undefined，与 next() 相同）；跳过用户代码与结果对象之外的反射调用。
  // next() 抛错属于“迭代产生 abrupt completion”，此时不能触发 IteratorClose；
  // 用帧标记告知关闭处理器跳过（成功后立即清除，避免影响后续完成）。
  82: (ctx) => {
    const { frame } = ctx;
    const it82 = stPop(frame);
    if (it82 !== null && typeof it82 === "object" && FAST_ITER in it82) {
      const fast = it82 as FastIter;
      const idx = fast.idx++;
      stPush(
        frame,
        idx < fast.arr.length
          ? { value: fast.arr[idx], done: false }
          : { value: undefined, done: true },
      );
      return;
    }
    const nm82 = Reflect.get(Object(it82), "next");
    frame.skipIteratorClose = true;
    const result82 = Reflect.apply(nm82, it82, []);
    frame.skipIteratorClose = false;
    stPush(frame, result82);
  },
  // ITERATOR_CLOSE：调用迭代器的 return() 关闭（无 return 时无操作）。
  83: (ctx) => {
    const { frame } = ctx;
    const it83 = stPop(frame);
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
  // ITERATOR_CLOSE_THROW：abrupt 完成时关闭迭代器。
  // throw 完成：关闭错误被吞掉，保留原始异常；return 完成：关闭错误必须传播。
  87: (ctx) => {
    const { frame } = ctx;
    // 栈序为 [completion, iterator]，完成信号在迭代器下方。
    const isReturnCompletion =
      frame.sp > 1 && frame.stack[frame.sp - 2] instanceof ReturnSignal;
    const it87 = stPop(frame);
    if (frame.skipIteratorClose === true) {
      frame.skipIteratorClose = false;
      return; // next() 自身抛错：不关闭迭代器，交回原异常
    }
    try {
      const rm87 = Reflect.get(Object(it87), "return");
      if (rm87 === undefined || rm87 === null) return;
      if (typeof rm87 !== "function") {
        throw new TypeError(
          "Byteveil VM: iterator return method is not callable",
        );
      }
      const inner87 = Reflect.apply(rm87, it87, []);
      if (
        inner87 === null ||
        (typeof inner87 !== "object" && typeof inner87 !== "function")
      ) {
        throw new TypeError(
          "Byteveil VM: iterator return method did not return an object",
        );
      }
    } catch (closeErr) {
      if (isReturnCompletion) throw closeErr;
      // throw 完成优先，吞掉关闭错误。
    }
  },
  // ASYNC_FROM_SYNC：for-await 回退路径，把同步迭代器包成 AsyncFromSyncIterator。
  131: (ctx) => {
    stPush(ctx.frame, makeAsyncFromSyncIterator(stPop(ctx.frame)));
  },
};
