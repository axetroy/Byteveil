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
export const LOOP_PLAN_PROGRAM = 7;
export const LOOP_PLAN_ITERATOR_FOR_OF = 8;
export const LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE = 9;
export const LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE = 10;
export const LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE = 11;
export const LOOP_PLAN_FOR_IN = 12;
export const LOOP_PLAN_ARRAY_FOR_OF_PROGRAM = 13;
export const LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM = 14;
export const LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM = 15;

/** 算术运算符编号：`+ - * / %`。 */
export const LOOP_OP_ADD = 0;
export const LOOP_OP_SUB = 1;
export const LOOP_OP_MUL = 2;
export const LOOP_OP_DIV = 3;
export const LOOP_OP_MOD = 4;

/** 程序计划循环条件比较符编号。 */
export const LOOP_CMP_LT = 0;
export const LOOP_CMP_LE = 1;
export const LOOP_CMP_GT = 2;
export const LOOP_CMP_GE = 3;
export const LOOP_CMP_SEQ = 4;
export const LOOP_CMP_SNE = 5;
export const LOOP_CMP_EQ = 6;
export const LOOP_CMP_NE = 7;

/** 程序计划 mini 指令编号。 */
export const MINI_OP_LOAD = 0;
export const MINI_OP_LOAD2 = 1;
export const MINI_OP_PUSH = 2;
export const MINI_OP_STORE = 3;
export const MINI_OP_BINARY = 4;
export const MINI_OP_BINARY_CONST = 5;
export const MINI_OP_UNARY = 6;
export const MINI_OP_ACCUM_LOCAL = 7;
export const MINI_OP_ACCUM_CONST = 8;
export const MINI_OP_ACCUM_MUL_CONST = 9;
export const MINI_OP_RESOLVE_SPREAD = 10;
export const MINI_OP_INC = 11;
/** 整数跳表累加分派：`[12, slot, opCode, min, defaultOrNull, [values...]]`。 */
export const MINI_OP_SWITCH_ACCUM = 12;
/** 槽位赋值：`[13, dst, src]`。 */
export const MINI_OP_ASSIGN = 13;
/** 槽位二元运算：`[14, dst, left, right, opCode]`。 */
export const MINI_OP_BINARY_LOCAL = 14;
/** 槽位-常量二元运算：`[15, dst, src, opCode, const]`。 */
export const MINI_OP_BINARY_CONST_LOCAL = 15;
/** 嵌套累加：`[16, dst, a, b, innerOp, outerOp]`。 */
export const MINI_OP_ACCUM_NESTED = 16;
/** 三层嵌套累加：`[17, dst, a, b, c, op1, op2, outerOp]`。 */
export const MINI_OP_ACCUM_NESTED3 = 17;
/** 带常量右叶的嵌套累加：`[18, dst, a, innerOp, const, outerOp]`。 */
export const MINI_OP_ACCUM_NESTED_CONST = 18;
/** 栈上动态键属性读取：`[19]`，弹出 `[base, key]` 压入 `base[key]`。 */
export const MINI_OP_GET_PROPERTY = 19;
/** 可选中属性读取：`[20, slot, keyConst]`。 */
export const MINI_OP_OPTIONAL_GET = 20;
/** 空值合并常量选择：`[21, slot, valueConst]`。 */
export const MINI_OP_NULLISH_SELECT = 21;
/** 无条件跳转：`[22, targetPc]`（targetPc == 指令总数表示结束本轮迭代）。 */
export const MINI_OP_JUMP = 22;
/** 栈顶条件为假时跳转：`[23, targetPc]`（弹出栈顶条件值）。 */
export const MINI_OP_BRANCH_IF_FALSE = 23;
/** 槽位比较为假时跳转：`[24, first, second, opCode, targetPc]`。 */
export const MINI_OP_BRANCH_CMP = 24;
/** 槽位-常量比较为假时跳转：`[25, slot, opCode, const, targetPc]`。 */
export const MINI_OP_BRANCH_CMP_CONST = 25;
/** 槽位动态键属性读取：`[26, baseSlot, keySlot]`，压入 `base[key]`。 */
export const MINI_OP_GET_PROPERTY_DYNAMIC = 26;
/** 索引元素累加：`[27, target, base, index, opCode]`，`target = target op base[index]`。 */
export const MINI_OP_ACCUM_INDEX_LOCAL = 27;
/** 栈顶对象常量键属性读取：`[28, keyConst]`，弹出对象并压入 `obj[key]`。 */
export const MINI_OP_GET_PROPERTY_CONST = 28;
/** 槽位对象常量键属性读取：`[29, slot, keyConst]`，压入 `slot[key]`。 */
export const MINI_OP_GET_PROPERTY_LOCAL_CONST = 29;
/** 常量左操作数槽位赋值：`[30, dst, src, opCode, const]`，`dst = const op src`。 */
export const MINI_OP_BINARY_LEFT_CONST_LOCAL = 30;
/** 右叶常量嵌套累加：`[31, dst, a, b, p1, p2, const, outer]`。 */
export const MINI_OP_ACCUM_NESTED_DEEP = 31;
/** 左右常量叶嵌套累加：`[32, dst, a, const1, p1, const2, p2, outer]`。 */
export const MINI_OP_ACCUM_NESTED_LEFT_CONST = 32;
/** 槽位属性写入（动态键）：`[33, obj, key, value]`。 */
export const MINI_OP_SET_PROPERTY_LOCAL = 33;
/** 常量键槽位属性写入：`[34, obj, value, keyConst]`。 */
export const MINI_OP_SET_PROPERTY_LOCAL_CONST = 34;
/** 常量键值槽位属性写入：`[35, obj, keyConst, valueConst]`。 */
export const MINI_OP_SET_PROPERTY_CONST_LOCAL = 35;
/** 属性复合赋值（局部右操作数）：`[36, obj, key, source, result, opCode]`。 */
export const MINI_OP_PROP_ACCUM_LOCAL = 36;
/** 属性复合赋值（常量右操作数）：`[37, obj, key, result, opCode, const]`。 */
export const MINI_OP_PROP_ACCUM_CONST_LOCAL = 37;
/**
 * 跳转编码里的 break 哨兵目标：运行时遇到它以跳出整段循环（不执行隐式步进
 * 与条件重查）。程序指令数上限 64，正常跳转目标不会占用 127。
 */
export const MINI_BREAK_PC = 127;

/** mini 二元 / 累加运算符编号（与原生 JS 运算符一一对应）。 */
export const MINI_BIN_ADD = 0;
export const MINI_BIN_SUB = 1;
export const MINI_BIN_MUL = 2;
export const MINI_BIN_DIV = 3;
export const MINI_BIN_MOD = 4;
export const MINI_BIN_POW = 5;
export const MINI_BIN_BIT_AND = 6;
export const MINI_BIN_BIT_OR = 7;
export const MINI_BIN_BIT_XOR = 8;
export const MINI_BIN_SHL = 9;
export const MINI_BIN_SHR = 10;
export const MINI_BIN_USHR = 11;
export const MINI_BIN_SEQ = 12;
export const MINI_BIN_SNE = 13;
export const MINI_BIN_EQ = 14;
export const MINI_BIN_NE = 15;
export const MINI_BIN_LT = 16;
export const MINI_BIN_LE = 17;
export const MINI_BIN_GT = 18;
export const MINI_BIN_GE = 19;

/** mini 一元运算符编号。 */
export const MINI_UNARY_NEG = 0;
export const MINI_UNARY_POS = 1;
export const MINI_UNARY_NOT = 2;
export const MINI_UNARY_TYPEOF = 3;
export const MINI_UNARY_VOID = 4;
export const MINI_UNARY_BIT_NOT = 5;

/** 比较运算符 → 计划比较编号。 */
export function loopCompareCode(operator: string): number | undefined {
  switch (operator) {
    case "<":
      return LOOP_CMP_LT;
    case "<=":
      return LOOP_CMP_LE;
    case ">":
      return LOOP_CMP_GT;
    case ">=":
      return LOOP_CMP_GE;
    case "===":
      return LOOP_CMP_SEQ;
    case "!==":
      return LOOP_CMP_SNE;
    case "==":
      return LOOP_CMP_EQ;
    case "!=":
      return LOOP_CMP_NE;
    default:
      return undefined;
  }
}

/** 二元 / 累加运算符 → mini 运算符编号。 */
export function miniBinaryCode(operator: string): number | undefined {
  switch (operator) {
    case "+":
      return MINI_BIN_ADD;
    case "-":
      return MINI_BIN_SUB;
    case "*":
      return MINI_BIN_MUL;
    case "/":
      return MINI_BIN_DIV;
    case "%":
      return MINI_BIN_MOD;
    case "**":
      return MINI_BIN_POW;
    case "&":
      return MINI_BIN_BIT_AND;
    case "|":
      return MINI_BIN_BIT_OR;
    case "^":
      return MINI_BIN_BIT_XOR;
    case "<<":
      return MINI_BIN_SHL;
    case ">>":
      return MINI_BIN_SHR;
    case ">>>":
      return MINI_BIN_USHR;
    case "===":
      return MINI_BIN_SEQ;
    case "!==":
      return MINI_BIN_SNE;
    case "==":
      return MINI_BIN_EQ;
    case "!=":
      return MINI_BIN_NE;
    case "<":
      return MINI_BIN_LT;
    case "<=":
      return MINI_BIN_LE;
    case ">":
      return MINI_BIN_GT;
    case ">=":
      return MINI_BIN_GE;
    default:
      return undefined;
  }
}

/** 一元运算符 → mini 运算符编号。 */
export function miniUnaryCode(operator: string): number | undefined {
  switch (operator) {
    case "-":
      return MINI_UNARY_NEG;
    case "+":
      return MINI_UNARY_POS;
    case "!":
      return MINI_UNARY_NOT;
    case "typeof":
      return MINI_UNARY_TYPEOF;
    case "void":
      return MINI_UNARY_VOID;
    case "~":
      return MINI_UNARY_BIT_NOT;
    default:
      return undefined;
  }
}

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
  /** 解构模式绑定槽列表（for-of 解构计划）。 */
  n?: number[];
  /** 运算符编号。 */
  o?: number;
  /** 内联常量（编码后的值）。 */
  v?: unknown;
  /** 程序计划：第二级属性键（仅在两级属性链上界时存在，编码后的值）。 */
  y?: unknown;
  /** 程序计划：循环条件比较符编号。 */
  q?: number;
  /** 程序计划：隐式索引步进（1 / -1；缺省 0）。 */
  s?: number;
  /** 程序计划：常量上界（编码后的值）。 */
  c?: unknown;
  /** 程序计划：mini 指令序列。 */
  w?: unknown;
}

/** 解码后的整数跳表累加表（默认动作始终执行写回）。 */
export interface DecodedSwitchAccum {
  readonly min: number;
  readonly values: readonly unknown[];
  readonly defaultValue: unknown;
}

/** 解码后的 mini 程序：并行数组便于运行时按 pc 直接取值。 */
export interface DecodedLoopProgram {
  readonly ops: Uint8Array;
  readonly a: Int32Array;
  readonly b: Int32Array;
  readonly c: Int32Array;
  readonly d: Int32Array;
  readonly e: Int32Array;
  readonly consts: readonly unknown[];
  readonly tables?: readonly DecodedSwitchAccum[];
  readonly maxStack: number;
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
  readonly step: number;
  readonly compare: number;
  /** 上界来源：0 = 局部槽，1 = 常量，2 = 属性读取，3 = 两级属性链读取。 */
  readonly boundKind: number;
  readonly boundSlot: number;
  readonly boundValue: Constant;
  readonly boundBase: number;
  readonly boundKey: Constant;
  readonly boundKey2: Constant;
  readonly program: DecodedLoopProgram | undefined;
  readonly pattern: readonly number[];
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

/** 解码 mini 指令序列：常量收集到独立表，栈深度在解码期算好。 */
function decodeLoopProgram(raw: unknown): DecodedLoopProgram {
  if (!Array.isArray(raw)) {
    throw new Error("loop plan: invalid program");
  }
  const ops: number[] = [];
  const a: number[] = [];
  const b: number[] = [];
  const c: number[] = [];
  const d: number[] = [];
  const e: number[] = [];
  const consts: unknown[] = [];
  const tables: DecodedSwitchAccum[] = [];
  const addConst = (value: unknown): number => {
    const index = consts.length;
    consts.push(decodeLoopPlanConstant(value));
    return index;
  };
  let depth = 0;
  let maxStack = 1;
  for (const item of raw) {
    if (!Array.isArray(item) || typeof item[0] !== "number") {
      throw new Error("loop plan: invalid mini op");
    }
    const op = item[0] as number;
    ops.push(op);
    a.push(0);
    b.push(0);
    c.push(0);
    d.push(0);
    e.push(0);
    const at = ops.length - 1;
    switch (op) {
      case MINI_OP_LOAD:
        a[at] = item[1] as number;
        depth += 1;
        break;
      case MINI_OP_LOAD2:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        depth += 2;
        break;
      case MINI_OP_PUSH:
        a[at] = addConst(item[1]);
        depth += 1;
        break;
      case MINI_OP_STORE:
        a[at] = item[1] as number;
        depth -= 1;
        break;
      case MINI_OP_BINARY:
        a[at] = item[1] as number;
        depth -= 1;
        break;
      case MINI_OP_BINARY_CONST:
        a[at] = item[1] as number;
        b[at] = addConst(item[2]);
        break;
      case MINI_OP_UNARY:
        a[at] = item[1] as number;
        break;
      case MINI_OP_ACCUM_LOCAL:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        break;
      case MINI_OP_ACCUM_CONST:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = addConst(item[3]);
        break;
      case MINI_OP_ACCUM_MUL_CONST:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = addConst(item[3]);
        break;
      case MINI_OP_RESOLVE_SPREAD:
        a[at] = item[1] as number;
        break;
      case MINI_OP_INC:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        break;
      case MINI_OP_SWITCH_ACCUM: {
        const rawValues = item[5];
        if (
          !Array.isArray(rawValues) ||
          typeof item[3] !== "number" ||
          !Number.isSafeInteger(item[3])
        ) {
          throw new Error("loop plan: invalid switch accum table");
        }
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = tables.length;
        tables.push({
          min: item[3],
          values: rawValues.map((value) => decodeLoopPlanConstant(value)),
          defaultValue: decodeLoopPlanConstant(item[4]),
        });
        depth -= 1;
        break;
      }
      case MINI_OP_ASSIGN:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        break;
      case MINI_OP_BINARY_LOCAL:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        d[at] = item[4] as number;
        break;
      case MINI_OP_BINARY_CONST_LOCAL:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        d[at] = item[3] as number;
        c[at] = addConst(item[4]);
        break;
      case MINI_OP_ACCUM_NESTED:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        d[at] = item[4] as number;
        e[at] = item[5] as number;
        break;
      case MINI_OP_ACCUM_NESTED3:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        d[at] = item[4] as number;
        e[at] =
          ((item[5] as number) & 31) |
          (((item[6] as number) & 31) << 5) |
          (((item[7] as number) & 31) << 10);
        break;
      case MINI_OP_ACCUM_NESTED_CONST:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        d[at] = item[3] as number;
        c[at] = addConst(item[4]);
        e[at] = item[5] as number;
        break;
      case MINI_OP_GET_PROPERTY:
        depth -= 1;
        break;
      case MINI_OP_OPTIONAL_GET:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = addConst(item[3]);
        break;
      case MINI_OP_NULLISH_SELECT:
        a[at] = item[1] as number;
        b[at] = addConst(item[2]);
        break;
      case MINI_OP_JUMP:
      case MINI_OP_BRANCH_IF_FALSE:
        a[at] = item[1] as number;
        if (op === MINI_OP_BRANCH_IF_FALSE) depth -= 1;
        break;
      case MINI_OP_BRANCH_CMP:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        d[at] = item[4] as number;
        break;
      case MINI_OP_BRANCH_CMP_CONST:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = addConst(item[3]);
        d[at] = item[4] as number;
        break;
      case MINI_OP_GET_PROPERTY_DYNAMIC:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        depth += 1;
        break;
      case MINI_OP_ACCUM_INDEX_LOCAL:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        d[at] = item[4] as number;
        break;
      case MINI_OP_GET_PROPERTY_CONST:
        b[at] = addConst(item[1]);
        break;
      case MINI_OP_GET_PROPERTY_LOCAL_CONST:
        a[at] = item[1] as number;
        b[at] = addConst(item[2]);
        depth += 1;
        break;
      case MINI_OP_BINARY_LEFT_CONST_LOCAL:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        d[at] = item[3] as number;
        c[at] = addConst(item[4]);
        break;
      case MINI_OP_ACCUM_NESTED_DEEP:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        d[at] = addConst(item[6]);
        e[at] =
          ((item[4] as number) & 31) |
          (((item[5] as number) & 31) << 5) |
          (((item[7] as number) & 31) << 10);
        break;
      case MINI_OP_ACCUM_NESTED_LEFT_CONST:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = addConst(item[3]);
        d[at] = addConst(item[5]);
        e[at] =
          ((item[4] as number) & 31) |
          (((item[6] as number) & 31) << 5) |
          (((item[7] as number) & 31) << 10);
        break;
      case MINI_OP_SET_PROPERTY_LOCAL:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        break;
      case MINI_OP_SET_PROPERTY_LOCAL_CONST:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = addConst(item[3]);
        break;
      case MINI_OP_SET_PROPERTY_CONST_LOCAL:
        a[at] = item[1] as number;
        b[at] = addConst(item[2]);
        c[at] = addConst(item[3]);
        break;
      case MINI_OP_PROP_ACCUM_LOCAL:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        d[at] = item[4] as number;
        e[at] = item[5] as number;
        break;
      case MINI_OP_PROP_ACCUM_CONST_LOCAL:
        a[at] = item[1] as number;
        b[at] = item[2] as number;
        c[at] = item[3] as number;
        d[at] = item[4] as number;
        e[at] = addConst(item[5]);
        break;
      default:
        throw new Error("loop plan: unknown mini op");
    }
    if (depth < 0) throw new Error("loop plan: program stack underflow");
    if (depth > maxStack) maxStack = depth;
  }
  if (depth !== 0) throw new Error("loop plan: program stack imbalance");
  // 跳转目标必须是合法的指令下标（等于指令数表示结束本轮迭代）。
  for (let i = 0; i < ops.length; i++) {
    let target: number | undefined;
    switch (ops[i]!) {
      case MINI_OP_JUMP:
      case MINI_OP_BRANCH_IF_FALSE:
        target = a[i]!;
        break;
      case MINI_OP_BRANCH_CMP:
      case MINI_OP_BRANCH_CMP_CONST:
        target = d[i]!;
        break;
      default:
        break;
    }
    if (
      target !== undefined &&
      target !== MINI_BREAK_PC &&
      (target < 0 || target > ops.length)
    ) {
      throw new Error("loop plan: invalid jump target");
    }
  }
  return {
    ops: Uint8Array.from(ops),
    a: Int32Array.from(a),
    b: Int32Array.from(b),
    c: Int32Array.from(c),
    d: Int32Array.from(d),
    e: Int32Array.from(e),
    consts,
    tables: tables.length > 0 ? tables : undefined,
    maxStack: maxStack + 1,
  };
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
  const isProgram = payload.k === LOOP_PLAN_PROGRAM;
  const isPatternDestructure =
    payload.k === LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE ||
    payload.k === LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE ||
    payload.k === LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE;
  const isForInPlan = payload.k === LOOP_PLAN_FOR_IN;
  const isProgramForOf =
    payload.k === LOOP_PLAN_ARRAY_FOR_OF_PROGRAM ||
    payload.k === LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM ||
    payload.k === LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM;
  if (isPatternDestructure) {
    if (
      !Array.isArray(payload.n) ||
      payload.n.length === 0 ||
      !payload.n.every((slot) => Number.isSafeInteger(slot) && slot >= 0)
    ) {
      throw new Error("loop plan: invalid destructure bindings");
    }
  }
  const boundKind = isProgram
    ? payload.b !== undefined
      ? 0
      : payload.c !== undefined
        ? 1
        : payload.y !== undefined
          ? 3
          : 2
    : 0;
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
    step: payload.s ?? 0,
    compare: payload.q ?? 0,
    boundKind,
    boundSlot: payload.b ?? 0,
    boundValue:
      payload.c === undefined ? undefined : decodeLoopPlanConstant(payload.c),
    boundBase: payload.a ?? 0,
    boundKey:
      payload.v === undefined ? undefined : decodeLoopPlanConstant(payload.v),
    boundKey2:
      payload.y === undefined ? undefined : decodeLoopPlanConstant(payload.y),
    program:
      isProgram || isPatternDestructure || isForInPlan || isProgramForOf
        ? decodeLoopProgram(payload.w)
        : undefined,
    pattern: isPatternDestructure ? (payload.n as number[]) : [],
  };
}
