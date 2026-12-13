/**
 * 常量折叠：把「两个常量做一次二元运算」在编译期算掉。
 *
 * 单独成模块是因为它有两个使用者：窥孔融合（optimizer）与跨块数据流
 * （constant-prop）。折叠本身必须严格保守——对象比较、抛错组合一律不碰。
 *
 * 安全边界：
 * - 只折叠原始字面量之间的运算。`+` 对对象会调 ToPrimitive，那个顺序与副作用
 *   必须在运行时发生。
 * - 比较运算遇到对象常量直接放弃：`1 == obj` 依赖 `obj` 的引用与 valueOf。
 * - `**`、移位、位运算等的 ToNumber 已在编译期由 JS 引擎完成，结果与运行时一致；
 *   BigInt 与 Number 混用会抛错，这里保留运行时语义。
 */

import type { Constant } from "../backend/bytecode/container.js";
import type { BinaryOperator } from "./nodes.js";

/** 可作为运行时原生运算直接折叠的二元运算符。 */
export const FOLDABLE = new Set<BinaryOperator>([
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
  "<",
  ">",
  "<=",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
]);

export const NO_FOLD = Symbol("no-fold");

/** 常量的真值（用于消除常量条件分支）。 */
export function isTruthyConstant(value: Constant): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "string") return value.length > 0;
  return true; // RegExp 等对象恒为真
}

/** 在编译期计算 `a op b`；无法安全折叠时返回 NO_FOLD。 */
function foldBinary(
  operator: BinaryOperator,
  a: Constant,
  b: Constant,
): Constant | typeof NO_FOLD {
  if (!FOLDABLE.has(operator)) return NO_FOLD;
  // 对象（如 RegExp）的相等比较依赖引用，不在编译期折叠。
  if (
    (operator === "==" ||
      operator === "!=" ||
      operator === "===" ||
      operator === "!==" ||
      operator === "<" ||
      operator === ">" ||
      operator === "<=" ||
      operator === ">=") &&
    (typeof a === "object" || typeof b === "object")
  ) {
    return NO_FOLD;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const x = a as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const y = b as any;
    let result: unknown;
    switch (operator) {
      case "+":
        result = x + y;
        break;
      case "-":
        result = x - y;
        break;
      case "*":
        result = x * y;
        break;
      case "/":
        result = x / y;
        break;
      case "%":
        result = x % y;
        break;
      case "**":
        result = x ** y;
        break;
      case "&":
        result = x & y;
        break;
      case "|":
        result = x | y;
        break;
      case "^":
        result = x ^ y;
        break;
      case "<<":
        result = x << y;
        break;
      case ">>":
        result = x >> y;
        break;
      case ">>>":
        result = x >>> y;
        break;
      case "<":
        result = x < y;
        break;
      case ">":
        result = x > y;
        break;
      case "<=":
        result = x <= y;
        break;
      case ">=":
        result = x >= y;
        break;
      case "==":
        // eslint-disable-next-line eqeqeq
        result = x == y;
        break;
      case "!=":
        // eslint-disable-next-line eqeqeq
        result = x != y;
        break;
      case "===":
        result = x === y;
        break;
      case "!==":
        result = x !== y;
        break;
      default:
        return NO_FOLD;
    }
    if (typeof result === "bigint") return result;
    if (
      typeof result === "number" ||
      typeof result === "string" ||
      typeof result === "boolean"
    ) {
      return result as Constant;
    }
    return NO_FOLD;
  } catch {
    // 例如 BigInt 与 Number 混合运算抛错：保留运行时语义，不折叠。
    return NO_FOLD;
  }
}

/**
 * 供数据流复用的折叠入口：无法安全折叠时返回 undefined。
 *
 * 与 `NO_FOLD` 哨兵的区别是调用方不必知道哨兵的存在——数据流里
 * 「折叠不了」就是「这条优化不适用」。
 */
export function foldConstantBinary(
  operator: BinaryOperator,
  a: Constant,
  b: Constant,
): Constant | undefined {
  const result = foldBinary(operator, a, b);
  return result === NO_FOLD ? undefined : result;
}
