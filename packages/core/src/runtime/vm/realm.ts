/**
 * 资源管理所需的 realm 内建补齐。
 *
 * `using` / `await using` 依赖 `Symbol.dispose`、`Symbol.asyncDispose` 与
 * `SuppressedError`。但并非每个 realm 都自带这些：
 *
 * - V8 只在主 realm 注入 `Symbol.dispose` / `Symbol.asyncDispose`（Node 用
 *   `Symbol.for("nodejs.dispose")` 定义），通过 `vm.createContext` 新建的
 *   realm 里两个符号都是 undefined；
 * - `SuppressedError` 是较新的内建，部分引擎尚未实现。
 *
 * 缺失时按规范补上，已存在则原样保留。符号用 `Symbol.for` 注册，保证与宿主
 * 的 well-known symbol 同一身份（well-known symbol 本就跨 realm 共享）。
 */

/** 宿主 Node 使用的注册键，取它可与主 realm 的 Symbol.dispose 同一身份。 */
const DISPOSE_KEY = "nodejs.dispose";
const ASYNC_DISPOSE_KEY = "nodejs.asyncDispose";

/** 按规范定义 well-known symbol：不可写、不可枚举、不可配置。 */
function defineWellKnown(
  target: object,
  name: string,
  value: symbol | undefined,
): void {
  if (value === undefined) return;
  if ((target as Record<string, unknown>)[name] !== undefined) return;
  try {
    Object.defineProperty(target, name, {
      value,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {
    // 冻结或受限的全局对象：保持原样，运行时会在使用处报缺少方法。
  }
}

function installDisposeSymbols(globals: object): void {
  const SymbolCtor = (globals as Record<string, unknown>).Symbol;
  if (typeof SymbolCtor !== "function") return;
  const symbolFor = (SymbolCtor as { for?: unknown }).for;
  if (typeof symbolFor !== "function") return;
  const make = symbolFor as (key: string) => symbol;
  defineWellKnown(SymbolCtor, "dispose", make(DISPOSE_KEY));
  defineWellKnown(SymbolCtor, "asyncDispose", make(ASYNC_DISPOSE_KEY));
}

/**
 * 补齐 `SuppressedError`：`using` 释放阶段出现多个异常时按规范折叠成
 * `SuppressedError` 链（最内层是被抑制的原始异常）。
 */
function installSuppressedError(globals: object): void {
  const g = globals as Record<string, unknown>;
  if (typeof g.SuppressedError === "function") return;
  const ErrorCtor = (typeof g.Error === "function" ? g.Error : Error) as
    ErrorConstructor | undefined;
  if (ErrorCtor === undefined) return;

  const proto = Object.create(ErrorCtor.prototype) as Record<string, unknown>;
  Object.defineProperty(proto, "constructor", {
    value: SuppressedError,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(proto, "name", {
    value: "SuppressedError",
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(proto, "message", {
    value: "",
    writable: true,
    enumerable: false,
    configurable: true,
  });

  function SuppressedError(
    this: Record<string, unknown> | void,
    error?: unknown,
    suppressed?: unknown,
    message?: unknown,
  ): object {
    // 规范允许不带 new 调用：此时同样构造一个新对象。
    const self = this instanceof SuppressedError ? this : Object.create(proto);
    Object.defineProperty(self, "error", {
      value: error,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(self, "suppressed", {
      value: suppressed,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    if (message !== undefined) {
      Object.defineProperty(self, "message", {
        value: String(message),
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    return self;
  }
  Object.defineProperty(SuppressedError, "prototype", {
    value: proto,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  // 与内建错误构造器一致：name 为可写、不可枚举的数据属性。
  Object.defineProperty(SuppressedError, "name", {
    value: "SuppressedError",
    writable: true,
    enumerable: false,
    configurable: true,
  });

  try {
    Object.defineProperty(globals, "SuppressedError", {
      value: SuppressedError,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // 冻结的全局对象：保持原样。
  }
}

/** 在创建运行时前补齐资源管理内建（幂等，已存在则不改动）。 */
export function ensureResourceManagementGlobals(globals: object): void {
  installDisposeSymbols(globals);
  installSuppressedError(globals);
}
