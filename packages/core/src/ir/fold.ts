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

import type { Constant } from "../bytecode/container.js";
import type { BinaryOperator, UnaryOperator } from "./nodes.js";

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
  // 对象（如 RegExp）可能带身份或可被运行时改写 ToPrimitive，任何运算都不折叠。
  // `null` 是原始值（typeof null === "object"），不在此列。
  if (
    (typeof a === "object" && a !== null) ||
    (typeof b === "object" && b !== null)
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

/**
 * 一元常量折叠：在编译期计算 `operator value`。
 *
 * 无法安全折叠时返回 {@link NO_FOLD}：`void` 等合法折叠结果可以是 `undefined`，
 * 因此不能像二元版本那样用 `undefined` 表示失败。安全边界：
 * - `+` / `-` / `~` 对对象常量（如 RegExp）可能调用被用户改写的 ToPrimitive，
 *   一律跳过；`+bigint` 会在运行期抛 TypeError，同样保留运行时抛错。
 * - `!` / `typeof` / `void` 不触发用户代码（对象恒为真、typeof 固定为 object），
 *   对原始常量与对象常量都可以直接折叠。
 * - 结果必须与原生表达式逐位一致，包括 `-0`、`NaN`、`Infinity`。
 */
export function foldConstantUnary(
  operator: UnaryOperator,
  value: Constant,
): Constant | typeof NO_FOLD {
  const isObject = typeof value === "object" && value !== null;
  if (isObject) {
    switch (operator) {
      case "!":
        return false;
      case "typeof":
        return "object";
      case "void":
        return undefined;
      default:
        return NO_FOLD;
    }
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const x = value as any;
    switch (operator) {
      case "!":
        return !x;
      case "typeof":
        return typeof value;
      case "void":
        return undefined;
      case "+":
        return +x;
      case "-":
        return -x;
      case "~":
        return ~x;
      default:
        return NO_FOLD;
    }
  } catch {
    // 例如一元 + 作用于 BigInt：保留运行时抛错。
    return NO_FOLD;
  }
}
