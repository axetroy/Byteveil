/**
 * AsyncFromSyncIterator：for-await 遇到只有 Symbol.iterator 的对象时的包装层。
 *
 * 包装后的 next() 返回 Promise：同步调用底层 next()，再按
 * AsyncFromSyncIteratorContinuation 的语义对 IteratorResult.value 做一次 Await，
 * 外层 for-await 的 `await next()` 再等一层。两层的相对顺序与 tick 数会被
 * test262 的 constructor getter 观察到，不能在循环里简化成「直接 await 同步
 * next() 的结果，再 await value」——那样第一次 await 拿到普通对象，节拍会错位。
 *
 * 读取顺序按规范：done 先于 value，两者都在第一次挂起之前同步读取；
 * done 用 ToBoolean，不能和 true 严格比较（`{ done: 1 }` 也算结束）。
 */

import { callHost } from "../../helpers.js";
import type { Value } from "../../types.js";

/** GetMethod 语义：null / undefined 视作不存在，其余非函数值抛 TypeError。 */
function getMethod(iter: Value, key: string): Value {
  const fn = Reflect.get(iter, key);
  if (fn === undefined || fn === null) return undefined;
  if (typeof fn !== "function") {
    throw new TypeError(
      "Byteveil VM: iterator " + key + " method is not callable",
    );
  }
  return fn;
}

/**
 * 调用同步迭代器方法并按 Continuation 语义处理结果。
 *
 * async 函数体在第一次 await 前同步执行：result 检查、done 与 value 的读取都
 * 发生在返回的 Promise 之前；call() 或 getter 抛错自动转成 rejected Promise。
 */
async function callMethod(
  fn: Value,
  iter: Value,
  args: Value[],
): Promise<Value> {
  const result = callHost(fn, iter, args) as Value;
  if (result === null || typeof result !== "object") {
    throw new TypeError("Byteveil VM: iterator result is not an object");
  }
  const done = !!Reflect.get(result, "done");
  const value = Reflect.get(result, "value");
  return { value: await value, done };
}

/**
 * 用同步迭代器构造 AsyncFromSyncIterator。
 *
 * next 方法在 GetIterator 时已经取好（与规范 [[NextMethod]] 一致）；return /
 * throw 按规范在调用时读取，因此对迭代器方法的后续改写可见。三个方法都返回
 * Promise；读取方法失败（非函数、抛错）走 reject。
 */
export function makeAsyncFromSyncIterator(iter: Value): Value {
  const nextMethod = getMethod(iter, "next");

  const wrapper: Record<PropertyKey, Value> = {
    next: (...args: Value[]): Promise<Value> =>
      callMethod(nextMethod, iter, args),
    return: (...args: Value[]): Promise<Value> =>
      (async (): Promise<Value> => {
        const fn = getMethod(iter, "return");
        // 底层没有 return 时按规范直接给出 { value, done: true }。
        if (fn === undefined) return { value: args[0], done: true };
        return callMethod(fn, iter, args);
      })(),
    throw: (...args: Value[]): Promise<Value> =>
      (async (): Promise<Value> => {
        const fn = getMethod(iter, "throw");
        if (fn === undefined) {
          // 没有 throw：先关闭同步迭代器，再以原值 reject；关闭错误优先。
          const close = getMethod(iter, "return");
          if (close !== undefined) callHost(close, iter, []);
          throw args[0];
        }
        return callMethod(fn, iter, args);
      })(),
  };
  Object.defineProperty(wrapper, Symbol.asyncIterator, {
    value: () => wrapper,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return wrapper as Value;
}
