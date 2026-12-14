/**
 * 运行时子路径入口的再导出层：`@byteveil/core/runtime` / `byteveil/runtime`。
 *
 * 运行时始终完整：核心解释器连同全部语法特性一次性装配，产物只需引用这一个
 * 入口。宿主可用 `featureHandlers` 覆盖个别 Opcode 实现，但不再按特性组合子集。
 */

export { createRuntime } from "./vm/runtime.js";
export type {
  CreateRuntimeOptions,
  ImportFn,
  RuntimeHandle,
} from "./vm/runtime.js";
