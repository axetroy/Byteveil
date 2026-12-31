/**
 * 循环计划（LOOP_PLAN）的编码契约。
 *
 * 编译期把整段循环的槽位号与常量值编成一段 JSON 字符串放进常量池；运行时
 * 首次执行该指令时解码并缓存专用执行器。这里不引用常量池下标（常量池扰动
 * 会移动计划字符串本身），常量值以类型标签内联编码，保证 `-0` / `NaN` /
 * `Infinity` / BigInt / 字符串都能无损往返。
 */

import type { Constant } from "./container.js";

/** 计划种类编号（与运行时的执行器分支一一对应）。 */
export const LOOP_PLAN_ACCUM_LOCAL = 0;
export const LOOP_PLAN_ACCUM_LOCAL_CONST = 1;
export const LOOP_PLAN_ACCUM_CONST = 2;
export const LOOP_PLAN_ACCUM_LOCAL_ARITH = 3;
export const LOOP_PLAN_ACCUM_LOCAL_MUL_CONST = 4;
export const LOOP_PLAN_ACCUM_INDEX = 5;
export const LOOP_PLAN_ARRAY_FOR_OF = 6;

/** 算术运算符编号：`+ - * / %`。 */
export const LOOP_OP_ADD = 0;
export const LOOP_OP_SUB = 1;
export const LOOP_OP_MUL = 2;
export const LOOP_OP_DIV = 3;
export const LOOP_OP_MOD = 4;

/** 计划编码的原始载荷（字段名压缩以缩短常量池字符串）。 */
export interface LoopPlanPayload {
  /** 种类。 */
  k: number;
  /** 是否有循环头前置条件检查。 */
  p: 0 | 1;
  /** 累加目标槽。 */
  t?: number;
  /** 第一个操作数槽。 */
  f?: number;
  /** 索引槽。 */
  i?: number;
  /** 上界槽。 */
  b?: number;
  /** 基对象 / 数组槽。 */
  a?: number;
  /** 循环变量槽（数组 for-of）。 */
  g?: number;
  /** 运算符编号。 */
  o?: number;
  /** 内联常量（编码后的值）。 */
  v?: unknown;
}

/** 解码后的计划：字段全部展开为数值，供执行器直接读取。 */
export interface DecodedLoopPlan {
  readonly kind: number;
  readonly precheck: boolean;
  readonly target: number;
  readonly first: number;
  readonly index: number;
  readonly bound: number;
  readonly base: number;
  readonly arr: number;
  readonly binding: number;
  readonly operator: number;
  readonly value: Constant;
}

/** 把常量值编码为可 JSON 化的带标签数组。 */
export function encodeLoopPlanConstant(value: Constant): unknown {
  if (value === undefined) return [0];
  if (value === null) return [1];
  if (typeof value === "boolean") return [2, value ? 1 : 0];
  if (typeof value === "number") {
    return [3, Object.is(value, -0) ? "-0" : String(value)];
  }
  if (typeof value === "bigint") return [4, value.toString()];
  if (typeof value === "string") return [5, value];
  throw new Error("loop plan: unsupported constant");
}

/** 解码带标签的常量值。 */
function decodeLoopPlanConstant(raw: unknown): Constant {
  if (!Array.isArray(raw)) {
    throw new Error("loop plan: invalid constant");
  }
  switch (raw[0]) {
    case 0:
      return undefined;
    case 1:
      return null;
    case 2:
      return raw[1] === 1;
    case 3: {
      const text = raw[1] as string;
      return text === "-0" ? -0 : Number(text);
    }
    case 4:
      return BigInt(raw[1] as string);
    case 5:
      return raw[1] as string;
    default:
      throw new Error("loop plan: invalid constant tag");
  }
}

/** 解码常量池里的计划字符串。 */
export function decodeLoopPlan(encoded: string): DecodedLoopPlan {
  const payload = JSON.parse(encoded) as LoopPlanPayload;
  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof payload.k !== "number"
  ) {
    throw new Error("loop plan: invalid payload");
  }
  return {
    kind: payload.k,
    precheck: payload.p === 1,
    target: payload.t ?? 0,
    first: payload.f ?? 0,
    index: payload.i ?? 0,
    bound: payload.b ?? 0,
    base: payload.a ?? 0,
    arr: payload.a ?? 0,
    binding: payload.g ?? 0,
    operator: payload.o ?? 0,
    value:
      payload.v === undefined ? undefined : decodeLoopPlanConstant(payload.v),
  };
}
