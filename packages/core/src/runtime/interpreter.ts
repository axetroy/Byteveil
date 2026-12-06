/**
 * VM 执行入口（单一运行时）。
 *
 * 自包含运行时只维护一份：`runtime/generator.ts` 的 {@link RUNTIME_SOURCE}。
 * 它既被 `obfuscate()` 内联进发布产物，也由 {@link createRuntime} 在开发期 /
 * 编程式场景直接执行，因此开发与发布共用同一实现，不再有第二套解释器。
 *
 * 本模块只保留句柄类型与执行入口；字节码统一以 `Uint8Array` 传入运行时。
 */

import { ByteveilError } from "../diagnostics/diagnostic.js";
import type { BytecodeModule } from "../bytecode/container.js";
import { serialize } from "../bytecode/serializer.js";
import { createRuntime } from "./loader.js";
import type { EnvironmentRecord } from "./frame.js";

/** 内部 VM 函数句柄：运行时（`__byteveilVM`）可识别的结构化对象。 */
export interface VMFunctionHandle {
  readonly __byteveilVM: true;
  readonly functionId: number;
  readonly environment?: EnvironmentRecord;
  /** 方法定义处的 home 对象（父原型 / 父构造），供 `super` 解析。 */
  readonly home?: object;
  /** 私有品牌：方法所属类定义求值期的原型 / 类句柄。 */
  brand?: unknown;
}

/** 创建一个可交给 VM 全局作用域调用的结构化函数句柄。 */
export function makeVMFunction(
  functionId: number,
  environment?: EnvironmentRecord,
  home?: object,
  brand?: unknown,
): VMFunctionHandle {
  return { __byteveilVM: true, functionId, environment, home, brand };
}

/** 判断是否为内部 VM 函数句柄。 */
export function isVMFunctionHandle(value: unknown): value is VMFunctionHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __byteveilVM?: unknown }).__byteveilVM === true
  );
}

export interface ExecuteOptions {
  args?: unknown[];
  thisValue?: unknown;
  globalObject?: object;
  /** 宿主提供的 import.meta 对象（缺省空对象）。 */
  importMeta?: object;
  /** 宿主提供的动态 import 实现（缺省抛「未配置」）。 */
  importFn?: ImportFn;
}

/** 宿主动态 import 实现：返回模块命名空间的 Promise。 */
export type ImportFn = (
  specifier: unknown,
  options?: unknown,
) => Promise<unknown>;

/** 缺省 importFn：未注入宿主实现时抛出明确错误。 */
function defaultImportFn(): Promise<unknown> {
  throw new Error("Byteveil VM: dynamic import is not configured");
}

/** 在指定模块中执行某个函数。async 入口返回 Promise，同步入口返回值。 */
export function executeFunction(
  module: BytecodeModule,
  functionId: number,
  options: ExecuteOptions = {},
): unknown {
  if (module.functions.length === 0) {
    throw new ByteveilError("Byteveil VM: module has no executable function");
  }
  const rt = createRuntime(serialize(module), {
    globals: options.globalObject ?? (globalThis as object),
    importMeta: options.importMeta ?? {},
    importFn: options.importFn ?? defaultImportFn,
  });
  return rt.call(functionId, options.args ?? [], options.thisValue);
}

/** 执行模块入口函数（函数 #0）。 */
export function execute(
  module: BytecodeModule,
  options: ExecuteOptions = {},
): unknown {
  return executeFunction(module, 0, options);
}
