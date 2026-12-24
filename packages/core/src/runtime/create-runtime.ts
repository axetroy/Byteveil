/**
 * 寄存器式 VM 的运行时入口：只接受寄存器容器（v18，魔数 BVRG）。
 */

import { decodeBase64 } from "../vm/base64.js";
import { decodeRegModuleBinary } from "../vm/codec.js";
import { createRegEngine, getModuleFeedbackVector } from "../vm/interpreter.js";
import { validateRegModule } from "../vm/transform.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Value = any;

/** 宿主动态 import 实现。 */
export type ImportFn = (
  specifier: unknown,
  options?: unknown,
) => Promise<unknown>;

/** 运行时实例：按函数编号调用字节码函数。 */
export interface RuntimeHandle {
  call(functionId: number, argv?: Value[], thisArg?: Value): Value;
}

export interface CreateRuntimeOptions {
  /** 宿主全局对象（缺省当前 realm 的 globalThis）。 */
  globals?: object;
  /** 宿主提供的 import.meta 对象。 */
  importMeta?: object;
  /** 宿主提供的动态 import 实现。 */
  importFn?: ImportFn;
  /**
   * 本运行时支持的逻辑 Opcode 白名单。传入后会在创建期校验模块，
   * 发现白名单外的 Opcode 立即报错；不传则保持完整运行时行为。
   */
  supportedOpcodes?: Iterable<number>;
}

/** 创建运行时实例：解码寄存器容器并返回按函数编号调用的句柄。 */
export function createRuntime(
  input: Uint8Array | string,
  options: CreateRuntimeOptions = {},
): RuntimeHandle {
  const bytes =
    typeof input === "string" ? decodeBase64(input) : (input as Uint8Array);
  const module = decodeRegModuleBinary(bytes);
  if (options.supportedOpcodes !== undefined) {
    validateRegModule(module, new Set(options.supportedOpcodes));
  }
  const globals = options.globals ?? (globalThis as object);
  const importMeta = options.importMeta ?? {};
  const importFn = options.importFn;
  const feedback = getModuleFeedbackVector(module);

  // 预先为每个函数创建引擎，并缓存其 run 函数。热路径（rt.call）
  // 直接进入 runStateSync，避免每次调用都经过 executeRegModule 的
  // 缓存查找（Array.prototype.find）与选项对象构建。
  const engines = new Map<
    number,
    (args: readonly unknown[], thisArg: unknown) => unknown
  >();
  for (let fid = 0; fid < module.functions.length; fid++) {
    engines.set(
      fid,
      createRegEngine(module, fid, {
        globals,
        feedbackVector: feedback,
        importMeta,
        importFn,
        recordBinaryFeedback: false,
      }),
    );
  }

  return {
    call: function (fid: number, argv: Value[], thisArg: Value) {
      const run = engines.get(fid)!;
      return run(argv || [], thisArg);
    },
  };
}
