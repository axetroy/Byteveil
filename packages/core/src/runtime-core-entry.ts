/**
 * 精简运行时入口（`@byteveil/core/runtime/core`、`byteveil/runtime/core`）。
 *
 * 仅包含核心解释器，不含类 / 私有成员等可选特性处理器；适用于源码未定义
 * `class` 的产物。未使用的特性处理器可由打包器摇树剔除。
 */

export {
  createCoreRuntime,
  type RuntimeHandle,
  type CreateRuntimeOptions,
} from "./runtime/vm/runtime.js";
export type { ImportFn } from "./runtime/vm/runtime.js";
