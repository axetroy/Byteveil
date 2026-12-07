/**
 * 运行时入口的再导出层。
 *
 * 默认入口 `byteveil/runtime` 组合“核心解释器 + 全部特性处理器”，保持向后兼容；
 * 未使用可选特性的产物可改用 `byteveil/runtime/core`（仅核心），按需组合特性模块。
 */

import { createCoreRuntime } from "./vm/runtime.js";
import { classFeatureHandlers } from "./vm/features/class.js";
import { iteratorFeatureHandlers } from "./vm/features/iterator.js";
import { methodsFeatureHandlers } from "./vm/features/methods.js";
import type {
  CreateRuntimeOptions,
  ImportFn,
  RuntimeHandle,
} from "./vm/types.js";

export { createCoreRuntime };
export type { CreateRuntimeOptions, ImportFn, RuntimeHandle };

/**
 * 完整运行时：核心 + 全部特性。
 * 携带自定义 `featureHandlers` 时与之合并（自定义优先）。
 */
export function createRuntime(
  bytes: Uint8Array | string,
  options: CreateRuntimeOptions = {},
): RuntimeHandle {
  return createCoreRuntime(bytes, {
    ...options,
    featureHandlers: {
      ...classFeatureHandlers,
      ...iteratorFeatureHandlers,
      ...methodsFeatureHandlers,
      ...options.featureHandlers,
    },
  });
}
