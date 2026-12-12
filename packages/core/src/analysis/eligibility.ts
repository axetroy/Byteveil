import type { FunctionLikeNode } from "../frontend/parser/ast-types.js";
import { DynamicCodeError, assertNoDynamicCode } from "./dynamic-code.js";

export interface EligibilityResult {
  readonly eligible: boolean;
  /** Present when `eligible` is false; explains the rejection. */
  readonly reason?: string;
}

/**
 * Lightweight first-pass eligibility check for the MVP virtualizable subset.
 *
 * This is intentionally conservative: anything it cannot prove safe is rejected
 * so the function falls back to native code (or errors under `fallback: "error"`).
 * Full semantic analysis (scope, closures, control flow) lands in later
 * milestones; this gate only covers function shape and parameter form.
 */
export function checkEligibility(fn: FunctionLikeNode): EligibilityResult {
  if (fn.async) {
    return { eligible: false, reason: "async functions are not supported" };
  }
  if (fn.generator) {
    return { eligible: false, reason: "generator functions are not supported" };
  }

  for (const param of fn.params) {
    if (param.type !== "Identifier") {
      return {
        eligible: false,
        reason: `parameter of type ${param.type} is not supported (expected simple identifier)`,
      };
    }
  }

  if (fn.body.type !== "BlockStatement") {
    return {
      eligible: false,
      reason: "expression-bodied functions are not supported",
    };
  }

  // 动态代码（eval / Function 构造器）无法虚拟化。这里与编译期判定保持一致，
  // 让候选函数报告不必等到真正编译才暴露拒绝原因。
  try {
    assertNoDynamicCode(fn);
  } catch (error) {
    if (error instanceof DynamicCodeError) {
      return { eligible: false, reason: error.message };
    }
    throw error;
  }

  return { eligible: true };
}
