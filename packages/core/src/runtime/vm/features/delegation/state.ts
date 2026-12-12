/**
 * yield* 委托状态机（op 74）。
 *
 * 规范里 yield* 是一段带多个挂起点的同步代码：有生成器时，那些局部变量由
 * 生成器函数体自己跨挂起保存。解释器去掉生成器后，只能把它们搬进 DelegState，
 * 由 st 决定恢复后从哪一步继续 —— 本文件就是那个状态机。
 *
 * 状态机只读写执行状态的「续点、交付值、委托槽位」三个字段，因此用 DelegHost
 * 窄接口声明依赖，不反向引用 interpreter 的执行循环。
 */

import type { Value, VMFrame } from "../../types.js";
import { ReturnSignal } from "../../completion.js";
import { stPush } from "../../helpers.js";

/** YIELD_DELEGATE（op 74）：恢复值交给 yield* 委托状态机。 */
export const RESUME_DELEG = 2;

/** yield* 委托状态机：已把值交给调用方，等待 next / throw / return。 */
const DELEG_YIELD = 0;
/** 已调用内层 next()，等待 await 结果（仅异步委托）。 */
const DELEG_NEXT = 1;
/** 已调用内层 throw()，等待 await 结果。 */
const DELEG_THROW = 2;
/** 已调用内层 return()，等待 await 结果。 */
const DELEG_RETURN = 3;
/** 内层没有 return 方法：等待 return 值自身的 await。 */
const DELEG_NO_RETURN = 4;
/** 内层没有 throw 方法：等待 IteratorClose 的 return() 结果（仅异步委托）。 */
const DELEG_CLOSE = 5;

/**
 * yield* 的跨挂起状态：迭代器记录 + 状态机节点。
 *
 * 规范里 yield* 是一段带多个挂起点的同步代码，生成器版本靠函数体本身保存
 * 局部变量；去掉生成器后只能把这些局部变量搬到这里，由 state 决定恢复后
 * 从哪一步继续。
 */
export interface DelegState {
  it: Value;
  next: Value;
  /** 0 = 同步迭代器；1 = 异步迭代器；2 = AsyncFromSyncIterator（同步调用 + await 值）。 */
  mode: 0 | 1 | 2;
  st: number;
  /** fromSync：done 先于 value 读取，值 await 之后才知道是否结束。 */
  done: boolean;
  /** 待交付给调用方的值。 */
  value: Value;
}

/**
 * 状态机用到的执行状态子集，interpreter.ts 的 ExecState 结构上兼容。
 * 只开放三项：否则状态机会悄悄依赖执行循环的内部细节。
 */
export interface DelegHost {
  /** 挂起续点；本模块写入 RESUME_DELEG 表示正在等待委托恢复。 */
  site: number;
  /** 挂起时原样交给生成器对象协议的值。 */
  suspValue: Value;
  /** 唯一的委托槽位：同一时刻最多一层 yield* 处于挂起。 */
  deleg: DelegState | undefined;
}

function isObjectValue(v: Value): boolean {
  return v !== null && (typeof v === "object" || typeof v === "function");
}

/** GetMethod 的迭代器版本：undefined / null 视作不存在；其余非函数值抛 TypeError。 */
function getIterMethod(obj: Value, key: symbol): Value {
  const fn = Reflect.get(Object(obj), key);
  if (fn === undefined || fn === null) return undefined;
  if (typeof fn !== "function") {
    throw new TypeError("Byteveil VM: iterator method is not callable");
  }
  return fn;
}

/** 记录一次委托挂起：star 为真交付内层结果对象本身，否则交付 {value,done:false}。 */
function suspendDeleg(vm: DelegHost, d: DelegState, star: boolean): true {
  d.st = DELEG_YIELD;
  vm.site = RESUME_DELEG;
  vm.suspValue = star
    ? { type: "yield-star", value: d.value }
    : { type: "yield-raw", value: d.value };
  return true;
}

/** 记录一次委托内的 await 挂起：恢复后按 st 决定如何读结果。 */
function suspendDelegAwait(
  vm: DelegHost,
  d: DelegState,
  st: number,
  value: Value,
): true {
  d.st = st;
  vm.site = RESUME_DELEG;
  vm.suspValue = value;
  return true;
}

/** 异步委托：驱动内层 next(received)，其结果是 promise（mode 1）或待 await 的值（mode 2）。 */
function delegNext(vm: DelegHost, d: DelegState, received: Value): boolean {
  const r: Value = Reflect.apply(d.next, d.it, [received]);
  if (d.mode === 1) return suspendDelegAwait(vm, d, DELEG_NEXT, r);
  if (!isObjectValue(r)) {
    throw new TypeError(
      "Byteveil VM: iterator next() did not return an object",
    );
  }
  // AsyncFromSyncIterator.next：done 先于 value，值要 await 一次。
  d.done = !!Reflect.get(Object(r), "done");
  return suspendDelegAwait(vm, d, DELEG_NEXT, Reflect.get(Object(r), "value"));
}

/**
 * yield* 的起点：解析迭代器记录后，要么直接完成（已压栈），要么挂起等待调用方。
 * 返回 true 表示已挂起（vm.suspValue 有效），false 表示结果已压栈。
 */
export function startDeleg(
  vm: DelegHost,
  frame: VMFrame,
  iterable: Value,
  asyncGen: boolean,
): boolean {
  const d: DelegState = {
    it: undefined,
    next: undefined,
    mode: 0,
    st: DELEG_YIELD,
    done: false,
    value: undefined,
  };
  if (asyncGen) {
    // 异步生成器 hint 为 async：优先 Symbol.asyncIterator，缺失时回退
    // Symbol.iterator 并包进 AsyncFromSyncIterator。后者的可观察语义是
    // 「同步 next/throw/return + await 结果中的 value」，因此直接持有内层
    // 同步迭代器，按 mode 2 逐次补 await。
    const asyncMethod = getIterMethod(iterable, Symbol.asyncIterator);
    if (asyncMethod === undefined) {
      const syncMethod = getIterMethod(iterable, Symbol.iterator);
      if (syncMethod === undefined) {
        throw new TypeError("Byteveil VM: value is not async iterable");
      }
      d.it = Reflect.apply(syncMethod, iterable, []);
      if (!isObjectValue(d.it)) {
        throw new TypeError("Byteveil VM: iterator is not an object");
      }
      d.mode = 2;
    } else {
      d.it = Reflect.apply(asyncMethod, iterable, []);
      if (!isObjectValue(d.it)) {
        throw new TypeError("Byteveil VM: iterator is not an object");
      }
      d.mode = 1;
    }
    d.next = Reflect.get(Object(d.it), "next");
    if (typeof d.next !== "function") {
      throw new TypeError("Byteveil VM: iterator has no next method");
    }
    vm.deleg = d;
    return delegNext(vm, d, undefined);
  }
  const syncMethod = getIterMethod(iterable, Symbol.iterator);
  if (syncMethod === undefined) {
    throw new TypeError("Byteveil VM: value is not iterable");
  }
  d.it = Reflect.apply(syncMethod, iterable, []);
  if (!isObjectValue(d.it)) {
    throw new TypeError("Byteveil VM: iterator is not an object");
  }
  d.next = Reflect.get(Object(d.it), "next");
  if (typeof d.next !== "function") {
    throw new TypeError("Byteveil VM: iterator has no next method");
  }
  vm.deleg = d;
  // 同步委托的第一步同步完成：done 就直接压栈，否则交付结果对象本身。
  const r0: Value = Reflect.apply(d.next, d.it, [undefined]);
  if (!isObjectValue(r0)) {
    throw new TypeError(
      "Byteveil VM: iterator next() did not return an object",
    );
  }
  if (Reflect.get(Object(r0), "done")) {
    stPush(frame, Reflect.get(Object(r0), "value"));
    vm.deleg = undefined;
    return false;
  }
  d.value = r0;
  return suspendDeleg(vm, d, true);
}

/**
 * yield* 的恢复：把调用方的 next / throw / return 转成对内的委托调用。
 * 返回 true 表示再次挂起，false 表示委托已结束（结果已压栈或已抛出完成信号）。
 */
export function resumeDeleg(
  vm: DelegHost,
  frame: VMFrame,
  isThrow: boolean,
  value: Value,
): boolean {
  const d = vm.deleg!;
  switch (d.st) {
    case DELEG_NEXT: {
      // await 内层 next() 的产物；此处的异常与 return 完成信号直接外传
      //（生成器版本里这两个 yield 不在 try 内）。
      if (isThrow) throw value;
      if (value instanceof ReturnSignal) throw value;
      if (d.mode === 1) {
        if (!isObjectValue(value)) {
          throw new TypeError(
            "Byteveil VM: iterator next() did not return an object",
          );
        }
        if (Reflect.get(Object(value), "done")) {
          stPush(frame, Reflect.get(Object(value), "value"));
          vm.deleg = undefined;
          return false;
        }
        d.value = Reflect.get(Object(value), "value");
      } else {
        if (d.done) {
          stPush(frame, value);
          vm.deleg = undefined;
          return false;
        }
        d.value = value;
      }
      return suspendDeleg(vm, d, false);
    }
    case DELEG_THROW: {
      if (isThrow) throw value;
      if (value instanceof ReturnSignal) throw value;
      let done: boolean;
      let inner: Value;
      if (d.mode === 1) {
        if (!isObjectValue(value)) {
          throw new TypeError(
            "Byteveil VM: iterator throw did not return an object",
          );
        }
        done = !!Reflect.get(Object(value), "done");
        inner = Reflect.get(Object(value), "value");
      } else {
        // mode 2：done 在 await 之前读取，结果对象在这里重建。
        done = d.done;
        inner = value;
      }
      if (done) {
        stPush(frame, inner);
        vm.deleg = undefined;
        return false;
      }
      d.value = inner;
      return suspendDeleg(vm, d, false);
    }
    case DELEG_RETURN: {
      if (isThrow) throw value;
      if (value instanceof ReturnSignal) throw value;
      let done: boolean;
      let inner: Value;
      if (d.mode === 1) {
        if (!isObjectValue(value)) {
          throw new TypeError(
            "Byteveil VM: iterator return did not return an object",
          );
        }
        done = !!Reflect.get(Object(value), "done");
        inner = Reflect.get(Object(value), "value");
      } else {
        done = d.done;
        inner = value;
      }
      // 规范：内层 return 完成时用内层结果的 value 结束 yield*；未完成时
      // 还要继续把结果 yield 出去，状态必须留着。
      if (done) {
        vm.deleg = undefined;
        throw new ReturnSignal(inner);
      }
      d.value = inner;
      return suspendDeleg(vm, d, false);
    }
    case DELEG_NO_RETURN: {
      // 内层没有 return 方法：async 生成器要把收到的 return 值再 Await 一次
      // 才作为完成值结束 yield*。
      if (isThrow) throw value;
      if (value instanceof ReturnSignal) throw value;
      vm.deleg = undefined;
      throw new ReturnSignal(value);
    }
    case DELEG_CLOSE: {
      // 内层没有 throw 方法时的 AsyncIteratorClose：关闭错误优先，否则抛
      // TypeError。await 本身被拒绝、结果非对象都算关闭错误。
      if (isThrow) throw value;
      if (value instanceof ReturnSignal) throw value;
      if (!isObjectValue(value)) {
        throw new TypeError(
          "Byteveil VM: iterator return did not return an object",
        );
      }
      throw new TypeError(
        "Byteveil VM: iterator does not provide a throw method",
      );
    }
    default: {
      // DELEG_YIELD：调用方恢复了委托挂起，按 next / throw / return 继续驱动。
      if (d.mode === 0) return resumeDelegSync(vm, frame, d, isThrow, value);
      return resumeDelegAsync(vm, frame, d, isThrow, value);
    }
  }
}

/** 同步委托：内层全是同步调用，一次恢复即可推进到下一个挂起点或结束。 */
function resumeDelegSync(
  vm: DelegHost,
  frame: VMFrame,
  d: DelegState,
  isThrow: boolean,
  value: Value,
): boolean {
  if (isThrow) {
    // throw 完成：优先委托内层 throw()。
    const tm = Reflect.get(Object(d.it), "throw");
    if (tm === undefined || tm === null) {
      // 没有 throw：IteratorClose 后抛 TypeError（关闭错误优先）。
      let closeError: Value | undefined;
      try {
        const rm = Reflect.get(Object(d.it), "return");
        if (rm !== undefined && rm !== null) {
          if (typeof rm !== "function") {
            throw new TypeError(
              "Byteveil VM: iterator return method is not callable",
            );
          }
          const rr = Reflect.apply(rm, d.it, []);
          if (!isObjectValue(rr)) {
            throw new TypeError(
              "Byteveil VM: iterator return did not return an object",
            );
          }
        }
      } catch (closeErr) {
        closeError = closeErr;
      }
      if (closeError !== undefined) throw closeError;
      throw new TypeError(
        "Byteveil VM: iterator does not provide a throw method",
      );
    }
    if (typeof tm !== "function") {
      throw new TypeError("Byteveil VM: iterator throw method is not callable");
    }
    const inner: Value = Reflect.apply(tm, d.it, [value]);
    if (!isObjectValue(inner)) {
      throw new TypeError(
        "Byteveil VM: iterator throw did not return an object",
      );
    }
    if (Reflect.get(Object(inner), "done")) {
      // 内层 throw 以 done 结束：yield* 正常完成。
      stPush(frame, Reflect.get(Object(inner), "value"));
      vm.deleg = undefined;
      return false;
    }
    d.value = inner;
    return suspendDeleg(vm, d, true);
  }
  if (value instanceof ReturnSignal) {
    // return 完成：用内层 return() 的结果决定后续；内层未完成时继续把结果
    // yield 出去，完成后以原始 received 值结束。
    const rm = Reflect.get(Object(d.it), "return");
    if (rm === undefined || rm === null) throw value;
    if (typeof rm !== "function") {
      throw new TypeError(
        "Byteveil VM: iterator return method is not callable",
      );
    }
    const inner: Value = Reflect.apply(rm, d.it, [value.value]);
    if (!isObjectValue(inner)) {
      throw new TypeError(
        "Byteveil VM: iterator return did not return an object",
      );
    }
    if (Reflect.get(Object(inner), "done")) {
      vm.deleg = undefined;
      throw new ReturnSignal(Reflect.get(Object(inner), "value"));
    }
    d.value = inner;
    return suspendDeleg(vm, d, true);
  }
  const ydr: Value = Reflect.apply(d.next, d.it, [value]);
  if (!isObjectValue(ydr)) {
    throw new TypeError(
      "Byteveil VM: iterator next() did not return an object",
    );
  }
  if (Reflect.get(Object(ydr), "done")) {
    stPush(frame, Reflect.get(Object(ydr), "value"));
    vm.deleg = undefined;
    return false;
  }
  d.value = ydr;
  return suspendDeleg(vm, d, true);
}

/** 异步委托：throw / return 的委托结果同样要先 await 再读 done / value。 */
function resumeDelegAsync(
  vm: DelegHost,
  frame: VMFrame,
  d: DelegState,
  isThrow: boolean,
  value: Value,
): boolean {
  if (isThrow) {
    const tm = Reflect.get(Object(d.it), "throw");
    if (tm === undefined || tm === null) {
      // 无 throw 方法：AsyncIteratorClose（return 结果需 await），关闭错误
      // 优先，否则抛 TypeError。
      const rm = Reflect.get(Object(d.it), "return");
      if (rm !== undefined && rm !== null) {
        if (typeof rm !== "function") {
          throw new TypeError(
            "Byteveil VM: iterator return method is not callable",
          );
        }
        return suspendDelegAwait(
          vm,
          d,
          DELEG_CLOSE,
          Reflect.apply(rm, d.it, []),
        );
      }
      throw new TypeError(
        "Byteveil VM: iterator does not provide a throw method",
      );
    }
    if (typeof tm !== "function") {
      throw new TypeError("Byteveil VM: iterator throw method is not callable");
    }
    const inner: Value = Reflect.apply(tm, d.it, [value]);
    if (d.mode === 1) return suspendDelegAwait(vm, d, DELEG_THROW, inner);
    if (!isObjectValue(inner)) {
      throw new TypeError(
        "Byteveil VM: iterator throw did not return an object",
      );
    }
    d.done = !!Reflect.get(Object(inner), "done");
    return suspendDelegAwait(
      vm,
      d,
      DELEG_THROW,
      Reflect.get(Object(inner), "value"),
    );
  }
  if (value instanceof ReturnSignal) {
    const rm = Reflect.get(Object(d.it), "return");
    if (rm === undefined || rm === null) {
      // 内层没有 return 方法：收到的 return 值要再 await 一次才作为完成值。
      return suspendDelegAwait(vm, d, DELEG_NO_RETURN, value.value);
    }
    if (typeof rm !== "function") {
      throw new TypeError(
        "Byteveil VM: iterator return method is not callable",
      );
    }
    const inner: Value = Reflect.apply(rm, d.it, [value.value]);
    if (d.mode === 1) return suspendDelegAwait(vm, d, DELEG_RETURN, inner);
    if (!isObjectValue(inner)) {
      throw new TypeError(
        "Byteveil VM: iterator return did not return an object",
      );
    }
    d.done = !!Reflect.get(Object(inner), "done");
    return suspendDelegAwait(
      vm,
      d,
      DELEG_RETURN,
      Reflect.get(Object(inner), "value"),
    );
  }
  return delegNext(vm, d, value);
}
