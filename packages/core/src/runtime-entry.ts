/**
 * 运行时子路径入口：`@byteveil/core/runtime`（以及 `byteveil/runtime`）。
 *
 * 供“可导入产物”使用：产物只需 import 本入口与内联字节码，无需内嵌运行时。
 */

// 运行时自身标记：构建插件据此跳过这个模块，不再靠安装路径推断。
/* byteveil:runtime */

export {
  createRuntime,
  type RuntimeHandle,
  type CreateRuntimeOptions,
} from "./runtime/loader.js";
export type { ImportFn } from "./runtime/loader.js";
