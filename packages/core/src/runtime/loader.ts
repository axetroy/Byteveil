/**
 * 运行时入口的再导出层。
 *
 * 默认入口 `byteveil/runtime` 组合“核心解释器 + 全部特性”，每个特性是一个
 * 自包含的 RuntimeFeature（handler + 恢复钩子 + 私有状态）；未使用可选特性
 * 的产物可改用 `byteveil/runtime/core`，只带核心解释器。
 */

import { createCoreRuntime } from "./vm/runtime.js";
import { classesFeature } from "./vm/features/classes/index.js";
import { delegationFeature } from "./vm/features/delegation/index.js";
import { iteratorsFeature } from "./vm/features/iterators/index.js";
import { methodsFeature } from "./vm/features/methods/index.js";
import type {
  CreateRuntimeOptions,
  ImportFn,
  RuntimeHandle,
} from "./vm/types.js";

export { createCoreRuntime };
export type { CreateRuntimeOptions, ImportFn, RuntimeHandle };

/** 全部可选特性，顺序即注入顺序。 */
export const ALL_RUNTIME_FEATURES = [
  classesFeature,
  delegationFeature,
  iteratorsFeature,
  methodsFeature,
];

/**
 * 完整运行时：核心 + 全部特性。
 * 用户传入的 `featureHandlers` 仍可与特性表合并（自定义优先）。
 */
export function createRuntime(
  bytes: Uint8Array | string,
  options: CreateRuntimeOptions = {},
): RuntimeHandle {
  return createCoreRuntime(bytes, {
    ...options,
    features: ALL_RUNTIME_FEATURES,
  });
}
