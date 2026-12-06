/**
 * 运行时入口的再导出层。
 *
 * 实现位于 ./runtime-source.ts（普通可导入模块）。保留本模块以稳定 `createRuntime`
 * 的导入路径。
 */

export {
  createRuntime,
  type RuntimeHandle,
  type CreateRuntimeOptions,
  type ImportFn,
} from "./runtime-source.js";
