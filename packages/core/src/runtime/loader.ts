/**
 * 运行时子路径入口的再导出层：`@byteveil/core/runtime` / `byteveil/runtime`。
 *
 * 运行时只包含寄存器式 VM 解释器与全部语法特性。
 */

export { createRuntime } from "./create-runtime.js";
export type {
  CreateRuntimeOptions,
  ImportFn,
  RuntimeHandle,
} from "./create-runtime.js";
