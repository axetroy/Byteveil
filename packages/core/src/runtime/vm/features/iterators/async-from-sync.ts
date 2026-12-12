/**
 * AsyncFromSyncIterator：for-await 遇到只有 Symbol.iterator 的对象时的包装层。
 *
 * 包装后的 next() 返回 Promise：同步调用底层 next()，再按
 * AsyncFromSyncIteratorContinuation 的语义对 IteratorResult.value 做一次 Await，
 * 外层 for-await 的 `await next()` 再等一层。两层的相对顺序与 tick 数会被
 * test262 的 constructor getter 观察到，不能在循环里简化成「直接 await 同步
 * next() 的结果，再 await value」——那样第一次 await 拿到普通对象，节拍会错位。
 */

import { callHost } from "../../helpers.js";
import type { Value } from "../../types.js";

/** 内建 Promise 在模块加载时定型，不随用户改写全局 Promise 变化。 */
const NativePromise: PromiseConstructor = Promise;

/** 取迭代器方法；接收者不是对象时由调用点抛 TypeError。 */
function method(iter: Value, key: string): Value {
  if (
    iter === null ||
    (typeof iter !== "object" && typeof iter !== "function")
  ) {
    throw new TypeError(
      "Byteveil VM: async-from-sync iterator is not an object",
    );
  }
  return Reflect.get(iter, key);
}

/**
 * 用同步迭代器构造 AsyncFromSyncIterator。
 *
 * 实现 next / return / throw 三个协议方法，外加返回自身的 Symbol.asyncIterator；
 * value 的 Await 放在这里，调用方拿到的 IteratorResult.value 已解包。
 */
export function makeAsyncFromSyncIterator(iter: Value): Value {
  const nextMethod = method(iter, "next");
  const returnMethod = method(iter, "return");
  const throwMethod = method(iter, "throw");

  const continuation = (call: () => Value): Promise<Value> =>
    (async (): Promise<Value> => {
      const result = call() as { done?: unknown; value?: unknown };
      if (result === null || typeof result !== "object") {
        throw new TypeError("Byteveil VM: iterator result is not an object");
      }
      const value = await result.value;
      return { value, done: result.done === true };
    })();

  const wrapper: Record<PropertyKey, Value> = {
    next: (...args: Value[]): Promise<Value> =>
      continuation(() => callHost(nextMethod, iter, args)),
    return: (...args: Value[]): Promise<Value> => {
      // 底层没有 return 时按规范直接给出 { value, done: true }。
      if (typeof returnMethod !== "function") {
        return NativePromise.resolve({ value: args[0], done: true });
      }
      return continuation(() => callHost(returnMethod, iter, args));
    },
    throw: (...args: Value[]): Promise<Value> => {
      if (typeof throwMethod !== "function") {
        return (async (): Promise<Value> => {
          throw args[0];
        })();
      }
      return continuation(() => callHost(throwMethod, iter, args));
    },
  };
  Reflect.set(wrapper, Symbol.asyncIterator, () => wrapper);
  return wrapper as Value;
}
