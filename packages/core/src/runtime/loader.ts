/**
 * 运行时加载器：唯一“字节码解释器”的编程式入口。
 *
 * 解释器只维护一份（{@link RUNTIME_SOURCE}），既被 `obfuscate()` 嵌入产物，
 * 也在这里被求值后直接调用，因此开发期与发布期共用同一实现。
 * 输入统一为 `Uint8Array`（兼容 base64 字符串）。
 */

import { RUNTIME_SOURCE } from "./generator.js";

/** 宿主动态 import 实现：返回模块命名空间的 Promise。 */
export type ImportFn = (
  specifier: unknown,
  options?: unknown,
) => Promise<unknown>;

/** 运行时实例：按函数编号调用字节码函数。 */
export interface RuntimeHandle {
  call(functionId: number, argv?: unknown[], thisArg?: unknown): unknown;
}

/** 运行时工厂（`RUNTIME_SOURCE` 求值后的产物）。 */
interface RuntimeFactory {
  create(
    bytecode: Uint8Array | string,
    globals?: object,
    importMeta?: object,
    importFn?: ImportFn,
  ): RuntimeHandle;
}

export interface CreateRuntimeOptions {
  /** 宿主全局对象（缺省当前 realm 的 globalThis）。 */
  globals?: object;
  /** 宿主提供的 import.meta 对象。 */
  importMeta?: object;
  /** 宿主提供的动态 import 实现。 */
  importFn?: ImportFn;
}

let factory: RuntimeFactory | undefined;

/** 惰性求值唯一的运行时源码（同 realm 内缓存，避免重复编译）。 */
function getFactory(): RuntimeFactory {
  if (!factory) {
    // 运行时源码是自包含 IIFE，求值后返回 ByteveilRuntime 单例。

    factory = new Function(
      `${RUNTIME_SOURCE}\nreturn ByteveilRuntime;`,
    )() as RuntimeFactory;
  }
  return factory;
}

/** 用字节码创建一个运行时实例（编程式 / 插件入口）。 */
export function createRuntime(
  bytecode: Uint8Array | string,
  options: CreateRuntimeOptions = {},
): RuntimeHandle {
  return getFactory().create(
    bytecode,
    options.globals ?? (globalThis as object),
    options.importMeta ?? {},
    options.importFn,
  );
}
