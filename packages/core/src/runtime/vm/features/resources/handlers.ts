/**
 * using / await using 的 opcode 处理器与恢复钩子。
 *
 * USING(70) 解析 dispose 方法；DISPOSE(71) 调用它，异步释放时挂起等待；
 * CHECK_DISPOSE_ERROR(102) 在正常完成路径抛出折叠后的释放异常。
 */

import {
  foldDisposeErrors,
  isClassHandle,
  stPop,
  stPush,
} from "../../helpers.js";
import type {
  FunctionHandle,
  OpcodeContext,
  OpcodeHandler,
  ResumeHandler,
  Value,
} from "../../types.js";

// 缓存同步/异步释放键，避免每次 USING 重复读取 Symbol.dispose / Symbol.asyncDispose。
let _syncDisposeKey: symbol | null = null;
let _asyncDisposeKey: symbol | null = null;
const getSyncDisposeKey = () => (_syncDisposeKey ??= Symbol.dispose);
const getAsyncDisposeKey = () => (_asyncDisposeKey ??= Symbol.asyncDispose);

/** 宿主 realm 的内建 Symbol 构造器与全局词法环境键（与核心解释器保持一致）。 */
const HOST_SYMBOL_CTOR = Symbol;
const INTRINSIC_SYNC_DISPOSE = Symbol.dispose;
const GLOBAL_LEX_KEY = Symbol.for("byteveil.realm.globalLex");

/** DISPOSE（op 71）的异步释放等待续点。 */
export const RESUME_DISPOSE = 3;

export const resourceHandlers: Record<number, OpcodeHandler> = {
  // USING：解析并压入 dispose 方法。
  130: (ctx) => {
    const isAsync = ctx.reader.readOperand() === 1;
    const res = stPop(ctx.frame);
    if (res === null || res === undefined) {
      // null/undefined 的 sync-dispose 资源不登记（规范 AddDisposableResource 早退）。
      stPush(ctx.frame, null);
      return;
    }
    // 非对象原始值不能作为 using 资源：CreateDisposableResource 会抛 TypeError。
    // 函数也是对象，允许通过。
    if (typeof res !== "object" && typeof res !== "function") {
      throw new TypeError(
        "Byteveil VM: resource must be an object or null/undefined",
      );
    }
    const key = isAsync ? getAsyncDisposeKey() : getSyncDisposeKey();
    let dispose = (res as Record<PropertyKey, Value>)[key];
    // await using 在缺少 Symbol.asyncDispose 时回退到 Symbol.dispose，
    // 同步释放方法也满足异步释放协议。
    if (isAsync && (dispose === undefined || dispose === null)) {
      dispose = (res as Record<PropertyKey, Value>)[getSyncDisposeKey()];
    }
    if (typeof dispose !== "function") {
      const sym = isAsync ? getAsyncDisposeKey() : getSyncDisposeKey();
      throw new TypeError(
        "Byteveil VM: resource has no " +
          (sym.description ?? String(sym)) +
          " method",
      );
    }
    stPush(ctx.frame, dispose);
  },

  // DISPOSE：调用 dispose 方法；异步释放时挂起等待结果。
  131: (ctx) => {
    const isAsync = ctx.reader.readOperand() === 1;
    const dispose = stPop(ctx.frame);
    const receiver = stPop(ctx.frame);
    // using 初始化失败时资源未登记（槽位保持 undefined），清理阶段直接跳过。
    if (dispose === undefined) return;
    if (dispose === null) {
      // 已登记但没有释放方法（资源为 null/undefined）：Dispose 的第 3 步
      // 仍要对 async-dispose 执行 Await(undefined) —— 这是 `await using`
      // 即便资源为空也要产生一次挂起的原因。
      if (isAsync) {
        ctx.suspend(RESUME_DISPOSE, undefined);
        return "suspend";
      }
      return;
    }
    let result: Value;
    try {
      if (
        typeof dispose === "function" &&
        (dispose as { __byteveilVM?: unknown }).__byteveilVM === true &&
        !isClassHandle(dispose)
      ) {
        // 已知 VM 函数句柄：直接走 callSync，跳过包装器 / invoke 闭包这一层；
        // 传入 home / brand / callee，私有字段与 super 语义保持不变。
        const fn = dispose as FunctionHandle;
        result = ctx.rt.callSync(
          fn.functionId,
          fn.environment,
          receiver,
          [],
          fn.home,
          undefined,
          fn.brand,
          fn,
        );
      } else {
        result = Reflect.apply(dispose, receiver, []);
      }
      if (isAsync) {
        // 异步释放：等待释放结果，reject 计入 disposeErrors。
        ctx.suspend(RESUME_DISPOSE, result);
        return "suspend";
      }
      void result;
    } catch (disposeErr) {
      // 释放阶段抛出的异常：按发生顺序追加，继续释放其余资源。
      // 逆序释放保证列表顺序即规范从内到外的包裹顺序。
      if (ctx.frame.disposeErrors === undefined) ctx.frame.disposeErrors = [];
      ctx.frame.disposeErrors.push(disposeErr);
    }
  },

  // CHECK_DISPOSE_ERROR：正常完成路径释放阶段若捕获到异常，按规范
  // 折叠成 SuppressedError 链后抛出；body 正常完成（completion=undefined）
  // 时首个异常直接成为最终异常，不会自抑制。
  132: (ctx) => {
    const pending = ctx.frame.disposeErrors;
    if (pending !== undefined && pending.length > 0) {
      ctx.frame.disposeErrors = undefined;
      throw foldDisposeErrors(ctx.rt.globals, undefined, pending);
    }
  },

  // IS_INTRINSIC_SYMBOL_DISPOSE：using 空 dispose 折叠守卫。仅当全局 Symbol
  // 是宿主内建构造器、无全局词法 / 入口函数遮蔽、USING 使用的同步释放键仍是
  // 内建 Symbol.dispose，且宿主未注入自定义特性处理器（否则折叠会跳过
  // USING / DISPOSE 覆盖）时压入 true；否则压入 false 走原 using 路径。
  352: (ctx) => {
    const globals = ctx.rt.globals as Record<string, unknown>;
    const fast =
      !ctx.rt.hasCustomFeatureHandlers &&
      globals === (globalThis as object) &&
      (globals as Record<symbol, unknown>)[GLOBAL_LEX_KEY] === undefined &&
      ctx.rt.nameToFunc["Symbol"] === undefined &&
      "Symbol" in globals &&
      globals.Symbol === HOST_SYMBOL_CTOR &&
      getSyncDisposeKey() === INTRINSIC_SYNC_DISPOSE;
    stPush(ctx.frame, fast);
  },
};

/** 异步释放等待恢复：异常并入 disposeErrors，正常完成则继续。 */
export const resumeDispose: ResumeHandler = (
  ctx: OpcodeContext,
  isThrow: boolean,
  value: Value,
): boolean => {
  if (isThrow) {
    if (ctx.frame.disposeErrors === undefined) ctx.frame.disposeErrors = [];
    ctx.frame.disposeErrors.push(value);
  }
  return false;
};
