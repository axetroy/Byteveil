/**
 * 迭代器特性处理器。
 *
 * `GET_ITERATOR` / `ITERATOR_STEP` / `ITERATOR_CLOSE` / `ITERATOR_CLOSE_THROW`
 * 仅在源码使用 for-of / for-await / 展开 / 解构等需要迭代协议时发射。拆出后，
 * 不使用迭代协议的产物可只打包核心运行时。
 */

import { ReturnSignal } from "../../completion.js";
import { throwTdzError } from "../../errors.js";
import {
  FAST_ITER,
  isFastIterator,
  isUntamperedArrayIterator,
  makeFastIterator,
  stPop,
  stPush,
  type FastIter,
} from "../../helpers.js";
import type { OpcodeHandler, Value, VMFrame } from "../../types.js";
import { makeAsyncFromSyncIterator } from "./async-from-sync.js";

/** 模块加载时定型的内建数组迭代器：用户篡改 Array.prototype 后不再相等。 */
const ARRAY_ITERATOR = Array.prototype[Symbol.iterator];

/** 零实参迭代协议调用的共享空实参表：Reflect.apply 不会修改实参表本身。 */
const EMPTY_ARGS: Value[] = [];

/**
 * 读一个局部槽位（当前帧，depth 0），语义与 `LOAD_LOCAL` 一致。
 *
 * 传进来的都是循环临时量，正常情况下一定已初始化；保留 TDZ 检查是为了与
 * 展开形态的抛错时机完全一致（字节码被篡改或 ir 生成错误时也不会静默读 undefined）。
 */
function readCellValue(frame: VMFrame, slot: number): Value {
  const cell = frame.environment[slot]!;
  if (!cell.initialized) {
    throwTdzError();
  }
  return cell.value;
}

/** 与 GET_ITERATOR 相同：取 Symbol.iterator 并调用，内建数组走快速迭代器。 */
function getIteratorFrom(value: Value): Value {
  const isArray = Array.isArray(value);
  const method = isArray
    ? value[Symbol.iterator]
    : Reflect.get(Object(value), Symbol.iterator);
  if (isArray && method === ARRAY_ITERATOR) return makeFastIterator(value);
  return Reflect.apply(method, value, EMPTY_ARGS);
}

/** 与 ITERATOR_CLOSE 相同：调用迭代器 return()，缺失时无操作。 */
function closeIterator(value: Value): void {
  const method = Reflect.get(Object(value), "return");
  if (method === undefined || method === null) return;
  if (typeof method !== "function") {
    throw new TypeError("Byteveil VM: iterator return method is not callable");
  }
  const result = Reflect.apply(method, value, EMPTY_ARGS);
  if (
    result === null ||
    (typeof result !== "object" && typeof result !== "function")
  ) {
    throw new TypeError(
      "Byteveil VM: iterator return method did not return an object",
    );
  }
}

/** 读迭代器结果对象的 done / value 属性（结果不是对象时按属性读取规则抛错）。 */
function readResultProperty(base: Value, key: string): Value {
  if (base === null || base === undefined) {
    throw new TypeError("cannot read property of " + base);
  }
  return base[key];
}

/** Opcode → 处理器（对应核心解释器 switch 中移除的迭代器分支）。 */
export const iteratorFeatureHandlers: Record<number, OpcodeHandler> = {
  // GET_ITERATOR：取 [Symbol.iterator] 并调用，得到迭代器对象。
  // 原生数组且 Symbol.iterator 未被篡改时走内部快速路径，跳过迭代器对象分配
  // 与逐元素的 Reflect.apply(next)（for-of 数组场景的最大热点）。
  120: (ctx) => {
    const { frame } = ctx;
    const v120 = stPop(frame);
    const isArray120 = Array.isArray(v120);
    const m120 = isArray120
      ? v120[Symbol.iterator]
      : Reflect.get(Object(v120), Symbol.iterator);
    if (isArray120 && m120 === ARRAY_ITERATOR) {
      stPush(frame, makeFastIterator(v120));
      return;
    }
    stPush(frame, Reflect.apply(m120, v120, EMPTY_ARGS));
  },
  // ITERATOR_STEP：调用迭代器的 next()。
  // 快速路径直接按下标取值，语义与内建数组迭代器一致（稀疏数组的空洞为
  // undefined，与 next() 相同）；跳过用户代码与结果对象之外的反射调用。
  // next() 抛错属于“迭代产生 abrupt completion”，此时不能触发 IteratorClose；
  // 用帧标记告知关闭处理器跳过（成功后立即清除，避免影响后续完成）。
  121: (ctx) => {
    const { frame } = ctx;
    const it121 = stPop(frame);
    if (it121 !== null && typeof it121 === "object" && FAST_ITER in it121) {
      const fast = it121 as FastIter;
      const idx = fast.idx++;
      stPush(
        frame,
        idx < fast.arr.length
          ? { value: fast.arr[idx], done: false }
          : { value: undefined, done: true },
      );
      return;
    }
    const nm121 = Reflect.get(Object(it121), "next");
    frame.skipIteratorClose = true;
    const result121 = Reflect.apply(nm121, it121, EMPTY_ARGS);
    frame.skipIteratorClose = false;
    stPush(frame, result121);
  },
  // ITERATOR_CLOSE：调用迭代器的 return() 关闭（无 return 时无操作）。
  122: (ctx) => {
    const { frame } = ctx;
    const it122 = stPop(frame);
    const rm122 = Reflect.get(Object(it122), "return");
    if (rm122 === undefined || rm122 === null) {
      return;
    }
    if (typeof rm122 !== "function") {
      throw new TypeError(
        "Byteveil VM: iterator return method is not callable",
      );
    }
    const rr122 = Reflect.apply(rm122, it122, EMPTY_ARGS);
    if (
      rr122 === null ||
      (typeof rr122 !== "object" && typeof rr122 !== "function")
    ) {
      throw new TypeError(
        "Byteveil VM: iterator return method did not return an object",
      );
    }
  },
  // ITERATOR_CLOSE_THROW：abrupt 完成时关闭迭代器。
  // throw 完成：关闭错误被吞掉，保留原始异常；return 完成：关闭错误必须传播。
  123: (ctx) => {
    const { frame } = ctx;
    // 栈序为 [completion, iterator]，完成信号在迭代器下方。
    const isReturnCompletion =
      frame.sp > 1 && frame.stack[frame.sp - 2] instanceof ReturnSignal;
    const it123 = stPop(frame);
    if (frame.skipIteratorClose === true) {
      frame.skipIteratorClose = false;
      return; // next() 自身抛错：不关闭迭代器，交回原异常
    }
    try {
      const rm123 = Reflect.get(Object(it123), "return");
      if (rm123 === undefined || rm123 === null) return;
      if (typeof rm123 !== "function") {
        throw new TypeError(
          "Byteveil VM: iterator return method is not callable",
        );
      }
      const inner123 = Reflect.apply(rm123, it123, EMPTY_ARGS);
      if (
        inner123 === null ||
        (typeof inner123 !== "object" && typeof inner123 !== "function")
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
  124: (ctx) => {
    stPush(ctx.frame, makeAsyncFromSyncIterator(stPop(ctx.frame)));
  },
  // ITERATOR_INIT：弹出可迭代对象，把迭代器与 done=false 写入两个槽位。
  // 合并 GET_ITERATOR + STORE_LOCAL + 常量 false 初始化，异常时机与顺序不变。
  390: (ctx) => {
    const { frame, reader } = ctx;
    const iteratorSlot = reader.readOperand();
    const doneSlot = reader.readOperand();
    const iterator = getIteratorFrom(stPop(frame));
    const iterCell = frame.environment[iteratorSlot]!;
    iterCell.value = iterator;
    iterCell.initialized = true;
    const doneCell = frame.environment[doneSlot]!;
    doneCell.value = false;
    doneCell.initialized = true;
  },
  // ITERATOR_CLOSE_IF_NOT_DONE：done 为真时跳过；否则读迭代器槽并关闭。
  // 先读 done 槽（未初始化抛 TDZ）再按需读迭代器槽，顺序与原展开一致。
  391: (ctx) => {
    const { frame, reader } = ctx;
    const iteratorSlot = reader.readOperand();
    const doneSlot = reader.readOperand();
    const done = readCellValue(frame, doneSlot);
    if (!done) {
      closeIterator(readCellValue(frame, iteratorSlot));
    }
  },
  // ITERATOR_STEP_BINDING：解构单步 + 声明初始化，值直接写入绑定槽。
  // 快速迭代器直接按下标取值；慢路径保持 next() 抛错不触发 IteratorClose 的
  // 标记语义，done 与 value 的读取顺序与展开指令完全一致。
  392: (ctx) => {
    const { frame, reader } = ctx;
    const iteratorSlot = reader.readOperand();
    const doneSlot = reader.readOperand();
    const bindingSlot = reader.readOperand();
    const iterator = readCellValue(frame, iteratorSlot);
    let done: Value;
    let value: Value;
    if (isFastIterator(iterator)) {
      const idx = iterator.idx++;
      if (idx < iterator.arr.length) {
        value = iterator.arr[idx];
        done = false;
      } else {
        value = undefined;
        done = true;
      }
    } else {
      const next = Reflect.get(Object(iterator), "next");
      frame.skipIteratorClose = true;
      const result = Reflect.apply(next, iterator, EMPTY_ARGS);
      frame.skipIteratorClose = false;
      done = readResultProperty(result, "done");
      value = done ? undefined : readResultProperty(result, "value");
    }
    const doneCell = frame.environment[doneSlot]!;
    doneCell.value = done;
    doneCell.initialized = true;
    const bindingCell = frame.environment[bindingSlot]!;
    bindingCell.value = value;
    bindingCell.initialized = true;
  },
  // ITERATOR_OPEN：for-of 的 GetIterator，弹出可迭代对象、压入迭代器。
  // 与 GET_ITERATOR 的差别是完整实现三个抛错点；内建数组走快速路径。
  125: (ctx) => {
    const { frame } = ctx;
    const iterable = stPop(frame);
    const isArray125 = Array.isArray(iterable);
    const method = isArray125
      ? iterable[Symbol.iterator]
      : Reflect.get(Object(iterable), Symbol.iterator);
    if (isArray125 && method === ARRAY_ITERATOR) {
      stPush(frame, makeFastIterator(iterable));
      return;
    }
    if (method === undefined || method === null) {
      throw new TypeError("Byteveil VM: value is not iterable");
    }
    if (typeof method !== "function") {
      throw new TypeError("Byteveil VM: iterator method is not callable");
    }
    const iterator = Reflect.apply(method, iterable, EMPTY_ARGS);
    if (
      iterator === null ||
      (typeof iterator !== "object" && typeof iterator !== "function")
    ) {
      throw new TypeError("Byteveil VM: iterator must be an object");
    }
    stPush(frame, iterator);
  },
  // ITERATOR_NEXT_BRANCH：for-of 的 IteratorStep + IteratorValue + 分支融合。
  // 读两个槽位（迭代器与只读一次的 next），读绝对跳转目标；迭代未结束时压入
  // value 并跳到循环体入口，结束时压入 undefined 占位并落空（消费占位后退出）。
  // done 为真时不读 value，与规范的求值顺序一致（多读一次 value 会触发额外
  // getter）。两槽读的是 cell.value，未初始化时抛 TDZ 错。
  355: (ctx) => {
    const { frame, reader, module } = ctx;
    const iterator = readCellValue(frame, reader.readOperand());
    const next = readCellValue(frame, reader.readOperand());
    const target =
      module.targetWidth === 2 ? reader.readU16() : reader.readU32();
    if (isFastIterator(iterator)) {
      const idx = iterator.idx++;
      if (idx < iterator.arr.length) {
        stPush(frame, iterator.arr[idx]);
        reader.pos = target;
      } else {
        stPush(frame, undefined);
      }
      return;
    }
    const result = Reflect.apply(next, iterator, EMPTY_ARGS);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      throw new TypeError("Iterator result is not an object");
    }
    if (Reflect.get(result, "done")) {
      stPush(frame, undefined);
      return;
    }
    stPush(frame, Reflect.get(result, "value"));
    reader.pos = target;
  },
  // ITERATOR_NEXT_UNCHECKED_BRANCH：与 355 同形，但编译期已证明两槽在循环前
  // 初始化且循环内不再改写，直接读 cell.value 跳过每轮两次 initialized 检查。
  // 内建数组快速路径根本用不到 next，只读其操作数下标、不访问环境槽。
  356: (ctx) => {
    const { frame, reader, module } = ctx;
    const iterator = frame.environment[reader.readOperand()]!.value;
    const nextSlot = reader.readOperand();
    const target =
      module.targetWidth === 2 ? reader.readU16() : reader.readU32();
    if (isFastIterator(iterator)) {
      const idx = iterator.idx++;
      if (idx < iterator.arr.length) {
        stPush(frame, iterator.arr[idx]);
        reader.pos = target;
      } else {
        stPush(frame, undefined);
      }
      return;
    }
    const next: Value = frame.environment[nextSlot]!.value;
    const result = Reflect.apply(next, iterator, EMPTY_ARGS);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      throw new TypeError("Iterator result is not an object");
    }
    if (Reflect.get(result, "done")) {
      stPush(frame, undefined);
      return;
    }
    stPush(frame, Reflect.get(result, "value"));
    reader.pos = target;
  },
  // ITERATOR_IS_FAST：循环入口一次性判定，压入是否为内建数组快速迭代器。
  342: (ctx) => {
    const { frame, reader } = ctx;
    const iterator = frame.environment[reader.readOperand()]!.value;
    stPush(frame, isFastIterator(iterator));
  },
  // ITERATOR_NEXT_FAST_BRANCH：快路径融合迭代步 + 分支，直接按下标取值，
  // 不读 next、不判类型；未结束时压入 value 并跳到循环体，结束压入占位落空。
  357: (ctx) => {
    const { frame, reader, module } = ctx;
    const iterator = frame.environment[reader.readOperand()]!.value as FastIter;
    const target =
      module.targetWidth === 2 ? reader.readU16() : reader.readU32();
    const idx = iterator.idx++;
    if (idx < iterator.arr.length) {
      stPush(frame, iterator.arr[idx]);
      reader.pos = target;
    } else {
      stPush(frame, undefined);
    }
  },
  // ITERATOR_NEXT_SLOW_BRANCH：慢路径融合迭代步 + 分支，直接调用缓存的 next，
  // 不判类型；未结束时压入 value 并跳到循环体，结束压入占位落空。
  358: (ctx) => {
    const { frame, reader, module } = ctx;
    const iterator = frame.environment[reader.readOperand()]!.value;
    const next: Value = frame.environment[reader.readOperand()]!.value;
    const target =
      module.targetWidth === 2 ? reader.readU16() : reader.readU32();
    const result = Reflect.apply(next, iterator, EMPTY_ARGS);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      throw new TypeError("Iterator result is not an object");
    }
    // 结果必为对象/函数，`Reflect.get(result, "done")` 与普通属性访问等价。
    const resultRecord = result as Record<string, Value>;
    if (resultRecord.done) {
      stPush(frame, undefined);
      return;
    }
    stPush(frame, resultRecord.value);
    reader.pos = target;
  },
  // CHECK_ARRAY_ITERABLE：数组 for-of 下标访问守卫，一条取代 11 条基础指令。
  // 用模块加载时定型的迭代器引用判定，原型被篡改时返回 false 回退迭代协议。
  359: (ctx) => {
    const { frame, reader } = ctx;
    const arr = frame.environment[reader.readOperand()]!.value;
    stPush(frame, isUntamperedArrayIterator(arr));
  },
  // ARRAY_INDEX_STEP_BRANCH：数组 for-of 下标访问迭代步 + 分支融合。
  // 每轮读 arr.length（与原生数组迭代器的 LengthOfArrayLike 一致），
  // i < len 时读 arr[i]、i++、压入元素并跳到 target；否则压入占位落空。
  360: (ctx) => {
    const { frame, reader, module } = ctx;
    const arr = frame.environment[reader.readOperand()]!.value as Value[];
    const indexCell = frame.environment[reader.readOperand()]!;
    const target =
      module.targetWidth === 2 ? reader.readU16() : reader.readU32();
    const i = indexCell.value as number;
    if (i < arr.length) {
      indexCell.value = i + 1;
      stPush(frame, arr[i]);
      reader.pos = target;
    } else {
      stPush(frame, undefined);
    }
  },
};
