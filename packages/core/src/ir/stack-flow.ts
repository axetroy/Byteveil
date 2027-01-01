/**
 * 指令操作数栈读写个数的近似推导（只用于分析期的栈模拟）。
 *
 * 多数指令的净栈效应由 `stackEffect` 给出；少数负效应指令同时压回结果，
 * 少数零效应指令原地改写栈顶，这里集中维护这两类名单，避免各分析各写一份。
 */

import type { IRInstruction } from "./nodes.js";
import { stackEffect } from "./verifier.js";

/** 净效应为负但会压回一个结果的指令。 */
export const NEG_RESULT_OPS = new Set<string>([
  "binary",
  "get-property",
  "delete",
  "nullish-select",
  "call",
  "super-call",
  "construct",
  "dynamic-import",
  "make-object-method",
  "make-template-object",
  "prepare-ref-key",
  "copy-data-excluded",
  "make-derived-class",
  "make-array",
  "make-object",
  "make-object-keys",
  "super-get",
]);

/** 净效应为 0 但弹出并压回栈顶值的指令。 */
export const TOP_TRANSFORM_OPS = new Set<string>([
  "get-property-const",
  "binary-const",
  "unary",
  "to-numeric",
  "to-property-key",
  "update-numeric",
  "typeof-global",
  "set-function-name",
  "set-function-name-key",
  "get-proto",
  "get-priv",
  "has-priv",
  "await",
  "yield",
  "yield-delegate",
  "spread-to-array",
  "finalize-array",
  "make-class",
  "make-method",
  "make-accessor",
  "for-in-keys",
  "get-iterator",
  "iterator-step",
  "iterator-open",
  "store-template-cache",
  "set-global-ref",
  "using",
]);

/** 返回指令从操作数栈弹出 / 压入的值个数。 */
export function stackPopsPushes(ins: IRInstruction): {
  pops: number;
  pushes: number;
} {
  if (ins.op === "dup") return { pops: 0, pushes: 1 };
  if (ins.op === "load-local2") return { pops: 0, pushes: 2 };
  const effect = stackEffect(ins);
  if (effect > 0) return { pops: 0, pushes: effect };
  if (effect < 0) {
    if (NEG_RESULT_OPS.has(ins.op)) {
      return { pops: 1 - effect, pushes: 1 };
    }
    return { pops: -effect, pushes: 0 };
  }
  if (TOP_TRANSFORM_OPS.has(ins.op)) return { pops: 1, pushes: 1 };
  return { pops: 0, pushes: 0 };
}

/**
 * 从空栈执行一段线性指令后的栈结果（0 或 1 个返回值）；中途下溢或
 * 结束遗留多于一个值时返回 undefined。
 *
 * 内联一个小函数 / 方法体时用它判断体是否把返回值留在栈上：
 * `return expr` 留下 1 个值，`return;` 与隐式结束留下 0 个值。
 */
export function linearStackResult(
  instructions: readonly IRInstruction[],
): 0 | 1 | undefined {
  let depth = 0;
  for (const ins of instructions) {
    depth += stackEffect(ins);
    if (depth < 0) return undefined;
  }
  if (depth === 0) return 0;
  if (depth === 1) return 1;
  return undefined;
}
