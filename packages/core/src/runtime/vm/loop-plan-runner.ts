/* eslint-disable @typescript-eslint/no-explicit-any, eqeqeq */
/**
 * LOOP_PLAN 计划执行器（CSP 安全版）。
 *
 * 编译期把简单计数循环（`for` / `do…while` / 数组 `for…of` 快路径）整段编成
 * 常量池计划；运行时一次 opcode 分发后，在紧凑的 JS `while` 循环里跑完全部
 * 迭代，省去每轮经 step 分发的开销与操作数解码。执行顺序、TDZ / const /
 * fnNameBinding 检查、异常时机与逐条展开完全一致：
 * - 平坦帧（裸值数组）走快速分支，已由编译期证明没有保护检查；
 * - Cell 帧逐项复刻原循环步处理器的检查顺序；
 * - 累加目标与索引槽在每轮写入，异常被外层处理器捕获时状态与展开一致。
 */

import {
  LOOP_CMP_EQ,
  LOOP_CMP_GE,
  LOOP_CMP_GT,
  LOOP_CMP_LE,
  LOOP_CMP_LT,
  LOOP_CMP_SEQ,
  LOOP_CMP_SNE,
  LOOP_OP_ADD,
  LOOP_OP_DIV,
  LOOP_OP_MUL,
  LOOP_OP_SUB,
  LOOP_PLAN_ACCUM_CONST,
  LOOP_PLAN_ACCUM_INDEX,
  LOOP_PLAN_ACCUM_LOCAL,
  LOOP_PLAN_ACCUM_LOCAL_ARITH,
  LOOP_PLAN_ACCUM_LOCAL_CONST,
  LOOP_PLAN_ACCUM_LOCAL_MUL_CONST,
  LOOP_PLAN_ARRAY_FOR_OF,
  LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE,
  LOOP_PLAN_ARRAY_FOR_OF_PROGRAM,
  LOOP_PLAN_FOR_IN,
  LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE,
  LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM,
  LOOP_PLAN_ITERATOR_FOR_OF,
  LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE,
  LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM,
  LOOP_PLAN_PROGRAM,
  MINI_BIN_ADD,
  MINI_BIN_BIT_AND,
  MINI_BIN_BIT_OR,
  MINI_BIN_BIT_XOR,
  MINI_BIN_DIV,
  MINI_BIN_EQ,
  MINI_BIN_GT,
  MINI_BIN_LE,
  MINI_BIN_LT,
  MINI_BIN_MOD,
  MINI_BIN_MUL,
  MINI_BIN_NE,
  MINI_BIN_POW,
  MINI_BIN_SEQ,
  MINI_BIN_SHL,
  MINI_BIN_SHR,
  MINI_BIN_SNE,
  MINI_BIN_SUB,
  MINI_BIN_USHR,
  MINI_BREAK_PC,
  MINI_OP_ACCUM_CONST,
  MINI_OP_ACCUM_INDEX_LOCAL,
  MINI_OP_ACCUM_NESTED_DEEP,
  MINI_OP_ACCUM_NESTED_LEFT_CONST,
  MINI_OP_BINARY_LEFT_CONST_LOCAL,
  MINI_OP_ACCUM_LOCAL,
  MINI_OP_ACCUM_MUL_CONST,
  MINI_OP_ACCUM_NESTED,
  MINI_OP_ACCUM_NESTED3,
  MINI_OP_ACCUM_NESTED_CONST,
  MINI_OP_ASSIGN,
  MINI_OP_BINARY,
  MINI_OP_BINARY_CONST,
  MINI_OP_BINARY_CONST_LOCAL,
  MINI_OP_BINARY_LOCAL,
  MINI_OP_GET_PROPERTY,
  MINI_OP_GET_PROPERTY_CONST,
  MINI_OP_GET_PROPERTY_DYNAMIC,
  MINI_OP_GET_PROPERTY_LOCAL_CONST,
  MINI_OP_BRANCH_CMP,
  MINI_OP_BRANCH_CMP_CONST,
  MINI_OP_BRANCH_IF_FALSE,
  MINI_OP_JUMP,
  MINI_OP_INC,
  MINI_OP_LOAD,
  MINI_OP_LOAD2,
  MINI_OP_NULLISH_SELECT,
  MINI_OP_OPTIONAL_GET,
  MINI_OP_PROP_ACCUM_CONST_LOCAL,
  MINI_OP_PROP_ACCUM_LOCAL,
  MINI_OP_PUSH,
  MINI_OP_RESOLVE_SPREAD,
  MINI_OP_SET_PROPERTY_CONST_LOCAL,
  MINI_OP_SET_PROPERTY_LOCAL,
  MINI_OP_SET_PROPERTY_LOCAL_CONST,
  MINI_OP_STORE,
  MINI_OP_SWITCH_ACCUM,
  MINI_OP_UNARY,
  MINI_UNARY_NEG,
  MINI_UNARY_NOT,
  MINI_UNARY_POS,
  MINI_UNARY_TYPEOF,
  MINI_UNARY_VOID,
  type DecodedLoopPlan,
  type DecodedLoopProgram,
} from "../../bytecode/loop-plan.js";
import type { Cell, EnvironmentRecord } from "../frame.js";
import { throwConstAssignError, throwTdzError } from "./errors.js";
import {
  hasDefaultArrayIterator,
  isFastIterator,
  isPrivateKeyString,
  isUntamperedArrayIterator,
  makeFastIterator,
  readIndexValue,
  readLocalPropertyValue,
  stPush,
  toNumeric,
  writeLocalProperty,
  writePlainPropertyValue,
} from "./helpers.js";
import type { Value, VMFrame } from "./types.js";

export type LoopPlanRunner = (
  frame: VMFrame,
  env: EnvironmentRecord | readonly Value[],
  isCellEnv: boolean,
) => void;

/** 迭代器协议零实参调用共享的空实参表。 */
const EMPTY_ARGS: Value[] = [];

/**
 * 循环体抛错时的 IteratorClose(throw 完成)：调用 `return()` 并吞掉关闭过程
 * 的任何错误（与 ITERATOR_CLOSE_THROW 的 throw 完成分支一致）。
 */
function closeIteratorForThrow(iterator: Value): void {
  try {
    const method = Reflect.get(Object(iterator), "return");
    if (method === undefined || method === null) return;
    if (typeof method !== "function") {
      throw new TypeError(
        "Byteveil VM: iterator return method is not callable",
      );
    }
    const result = Reflect.apply(method, iterator, EMPTY_ARGS);
    if (
      result === null ||
      (typeof result !== "object" && typeof result !== "function")
    ) {
      throw new TypeError(
        "Byteveil VM: iterator return method did not return an object",
      );
    }
  } catch {
    // throw 完成优先，吞掉关闭错误。
  }
}

/** 按编号执行原生算术运算，保留 JS 类型转换 / BigInt / valueOf 语义。 */
function applyArith(op: number, left: Value, right: Value): Value {
  switch (op) {
    case LOOP_OP_ADD:
      return (left as any) + (right as any);
    case LOOP_OP_SUB:
      return (left as any) - (right as any);
    case LOOP_OP_MUL:
      return (left as any) * (right as any);
    case LOOP_OP_DIV:
      return (left as any) / (right as any);
    default:
      return (left as any) % (right as any);
  }
}

/** 累加目标写入（与 *LocalToAccAndStore 相同的检查顺序）。 */
function writeAccumCell(frame: VMFrame, cell: Cell, next: Value): void {
  if (cell.constant === true) throwConstAssignError();
  if (cell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
    return;
  }
  if (cell.tdz === true && !cell.initialized) throwTdzError();
  cell.value = next;
  cell.initialized = true;
}

/** 写回槽位（与 MINI_OP_STORE 相同的 constant / NFE / TDZ 检查顺序）。 */
function storeCellValue(frame: VMFrame, cell: Cell, value: Value): void {
  if (cell.constant === true) throwConstAssignError();
  if (cell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
  } else {
    if (cell.tdz === true && !cell.initialized) throwTdzError();
    cell.value = value;
    cell.initialized = true;
  }
}

/** 索引槽自增（与 INCREMENT_LOCAL 相同的 TDZ / 写保护检查）。 */
function incrementCell(
  frame: VMFrame,
  env: EnvironmentRecord,
  slot: number,
): void {
  const cell = env[slot]!;
  if (!cell.initialized) throwTdzError();
  const numeric = toNumeric(cell.value);
  if (cell.constant === true) throwConstAssignError();
  if (cell.fnNameBinding === true) {
    if (frame.strict) throwConstAssignError();
  } else {
    cell.value = typeof numeric === "bigint" ? numeric + 1n : numeric + 1;
  }
}

/** 读取属性（非私有键且基对象非空时走键控读取快路径）。 */
function readProp(
  frame: VMFrame,
  base: Value,
  key: PropertyKey,
  isPrivate: boolean,
): Value {
  return !isPrivate && base != null
    ? (base as Record<PropertyKey, Value>)[key]
    : readIndexValue(frame, base, key, isPrivate);
}

/** 动态键属性读取：与 GET_PROPERTY 的 null 检查 / 私有键校验 / 原始值接收者一致。 */
function readMiniProperty(frame: VMFrame, base: Value, key: Value): Value {
  if (
    base === null ||
    base === undefined ||
    (typeof key === "string" && isPrivateKeyString(key))
  ) {
    return readIndexValue(frame, base, key);
  }
  return (base as Record<PropertyKey, Value>)[key as PropertyKey];
}

/** 程序计划的二元 / 累加运算：直接使用原生 JS 运算符。 */
function applyMiniBinary(op: number, left: Value, right: Value): Value {
  switch (op) {
    case MINI_BIN_ADD:
      return (left as any) + (right as any);
    case MINI_BIN_SUB:
      return (left as any) - (right as any);
    case MINI_BIN_MUL:
      return (left as any) * (right as any);
    case MINI_BIN_DIV:
      return (left as any) / (right as any);
    case MINI_BIN_MOD:
      return (left as any) % (right as any);
    case MINI_BIN_POW:
      return (left as any) ** (right as any);
    case MINI_BIN_BIT_AND:
      return (left as any) & (right as any);
    case MINI_BIN_BIT_OR:
      return (left as any) | (right as any);
    case MINI_BIN_BIT_XOR:
      return (left as any) ^ (right as any);
    case MINI_BIN_SHL:
      return (left as any) << (right as any);
    case MINI_BIN_SHR:
      return (left as any) >> (right as any);
    case MINI_BIN_USHR:
      return (left as any) >>> (right as any);
    case MINI_BIN_SEQ:
      return left === right;
    case MINI_BIN_SNE:
      return left !== right;
    case MINI_BIN_EQ:
      return (left as any) == (right as any);
    case MINI_BIN_NE:
      return (left as any) != (right as any);
    case MINI_BIN_LT:
      return (left as any) < (right as any);
    case MINI_BIN_LE:
      return (left as any) <= (right as any);
    case MINI_BIN_GT:
      return (left as any) > (right as any);
    default:
      return (left as any) >= (right as any);
  }
}

/** 程序计划的一元运算。 */
function applyMiniUnary(op: number, value: Value): Value {
  switch (op) {
    case MINI_UNARY_NEG:
      return -(value as any);
    case MINI_UNARY_POS:
      return +(value as any);
    case MINI_UNARY_NOT:
      return !(value as any);
    case MINI_UNARY_TYPEOF:
      return typeof (value as any);
    case MINI_UNARY_VOID:
      return undefined;
    default:
      return ~(value as any);
  }
}

/** 程序计划的循环条件比较。 */
function compareLoopValues(op: number, left: Value, right: Value): boolean {
  switch (op) {
    case LOOP_CMP_LT:
      return (left as any) < (right as any);
    case LOOP_CMP_LE:
      return (left as any) <= (right as any);
    case LOOP_CMP_GT:
      return (left as any) > (right as any);
    case LOOP_CMP_GE:
      return (left as any) >= (right as any);
    case LOOP_CMP_SEQ:
      return left === right;
    case LOOP_CMP_SNE:
      return left !== right;
    case LOOP_CMP_EQ:
      return (left as any) == (right as any);
    default:
      return (left as any) != (right as any);
  }
}

/** 程序计划新增的寄存器式 mini 指令（平坦帧）：放在主 switch 之外，保持热循环的
 * 既有 switch 形状与代码布局不被新分支撑大。 */
function execProgramExtraFlat(
  op: number,
  pc: number,
  A: Int32Array,
  B: Int32Array,
  C: Int32Array,
  D: Int32Array,
  E: Int32Array,
  pcConst: Value[],
  pcConst2: Value[],
  slots: Value[],
  st: Value[],
  sp: number,
  frame: VMFrame,
  pcKeyPrivate: Uint8Array,
): number {
  void pcConst2;
  switch (op) {
    case MINI_OP_ASSIGN:
      slots[A[pc]!] = slots[B[pc]!]!;
      break;
    case MINI_OP_BINARY_LOCAL: {
      const l = slots[B[pc]!]!;
      const r = slots[C[pc]!]!;
      slots[A[pc]!] = applyMiniBinary(D[pc]!, l, r);
      break;
    }
    case MINI_OP_BINARY_CONST_LOCAL: {
      const l = slots[B[pc]!]!;
      slots[A[pc]!] = applyMiniBinary(D[pc]!, l, pcConst[pc]!);
      break;
    }
    case MINI_OP_GET_PROPERTY: {
      const key = st[--sp]!;
      const base = st[--sp]!;
      st[sp++] = readMiniProperty(frame, base, key);
      break;
    }
    case MINI_OP_OPTIONAL_GET: {
      const cur = slots[B[pc]!]!;
      slots[A[pc]!] =
        cur == null
          ? undefined
          : readProp(
              frame,
              cur,
              pcConst[pc] as PropertyKey,
              pcKeyPrivate[pc] === 1,
            );
      break;
    }
    case MINI_OP_NULLISH_SELECT: {
      const a = A[pc]!;
      if (slots[a] == null) slots[a] = pcConst[pc]!;
      break;
    }
    default:
      throw new Error("loop plan: unknown mini op");
  }
  return sp;
}

/** 分支 / 属性扩展 mini 指令（平坦帧）：单独成函数，避免撑大既有 extra 处理器
 * 的 switch，影响已融合循环的性能。跳转时返回负数，编码新的 sp 与跳转目标。 */
function execProgramModernFlat(
  op: number,
  pc: number,
  A: Int32Array,
  B: Int32Array,
  C: Int32Array,
  D: Int32Array,
  E: Int32Array,
  pcConst: Value[],
  pcConst2: Value[],
  slots: Value[],
  st: Value[],
  sp: number,
  frame: VMFrame,
  pcKeyPrivate: Uint8Array,
): number {
  switch (op) {
    case MINI_OP_JUMP:
      return -(sp * 128 + A[pc]! + 1);
    case MINI_OP_BRANCH_IF_FALSE: {
      const condition = st[--sp]!;
      return condition ? sp : -(sp * 128 + A[pc]! + 1);
    }
    case MINI_OP_BRANCH_CMP:
      return applyMiniBinary(C[pc]!, slots[A[pc]!]!, slots[B[pc]!]!)
        ? sp
        : -(sp * 128 + D[pc]! + 1);
    case MINI_OP_BRANCH_CMP_CONST:
      return applyMiniBinary(B[pc]!, slots[A[pc]!]!, pcConst[pc]!)
        ? sp
        : -(sp * 128 + D[pc]! + 1);
    case MINI_OP_GET_PROPERTY_DYNAMIC:
      st[sp++] = readMiniProperty(frame, slots[A[pc]!]!, slots[B[pc]!]!);
      return sp;
    case MINI_OP_GET_PROPERTY_CONST: {
      const base = st[--sp]!;
      st[sp++] = readProp(
        frame,
        base,
        pcConst[pc] as PropertyKey,
        pcKeyPrivate[pc] === 1,
      );
      return sp;
    }
    case MINI_OP_GET_PROPERTY_LOCAL_CONST:
      st[sp++] = readProp(
        frame,
        slots[A[pc]!]!,
        pcConst[pc] as PropertyKey,
        pcKeyPrivate[pc] === 1,
      );
      return sp;
    case MINI_OP_ACCUM_INDEX_LOCAL: {
      const target = A[pc]!;
      const old = slots[target]!;
      const value = readIndexValue(frame, slots[B[pc]!]!, slots[C[pc]!]!);
      slots[target] = applyMiniBinary(D[pc]!, old, value);
      return sp;
    }
    case MINI_OP_BINARY_LEFT_CONST_LOCAL:
      slots[A[pc]!] = applyMiniBinary(D[pc]!, pcConst[pc]!, slots[B[pc]!]!);
      return sp;
    case MINI_OP_ACCUM_NESTED_DEEP: {
      const a = slots[B[pc]!]!;
      const b = slots[C[pc]!]!;
      const packed = E[pc]!;
      const inner2 = applyMiniBinary((packed >> 5) & 31, b, pcConst[pc]!);
      const d = slots[A[pc]!]!;
      const inner = applyMiniBinary(packed & 31, a, inner2);
      slots[A[pc]!] = applyMiniBinary((packed >> 10) & 31, d, inner);
      return sp;
    }
    case MINI_OP_ACCUM_NESTED_LEFT_CONST: {
      const d = slots[A[pc]!]!;
      const a = slots[B[pc]!]!;
      const packed = E[pc]!;
      const inner = applyMiniBinary(packed & 31, pcConst[pc]!, a);
      const mid = applyMiniBinary((packed >> 5) & 31, inner, pcConst2[pc]!);
      slots[A[pc]!] = applyMiniBinary((packed >> 10) & 31, d, mid);
      return sp;
    }
    case MINI_OP_SET_PROPERTY_LOCAL:
      writeLocalProperty(
        frame,
        slots[A[pc]!]!,
        slots[B[pc]!] as PropertyKey,
        slots[C[pc]!]!,
      );
      return sp;
    case MINI_OP_SET_PROPERTY_LOCAL_CONST: {
      const obj = slots[A[pc]!]!;
      const value = slots[B[pc]!]!;
      const key = pcConst[pc] as PropertyKey;
      if (pcKeyPrivate[pc] === 1) {
        writeLocalProperty(frame, obj, key, value);
      } else {
        writePlainPropertyValue(frame, obj, key, value);
      }
      return sp;
    }
    case MINI_OP_SET_PROPERTY_CONST_LOCAL: {
      const obj = slots[A[pc]!]!;
      const key = pcConst[pc] as PropertyKey;
      const value = pcConst2[pc]!;
      if (pcKeyPrivate[pc] === 1) {
        writeLocalProperty(frame, obj, key, value);
      } else {
        writePlainPropertyValue(frame, obj, key, value);
      }
      return sp;
    }
    case MINI_OP_PROP_ACCUM_LOCAL: {
      const oldValue = readLocalPropertyValue(
        frame,
        slots[A[pc]!]!,
        slots[B[pc]!] as PropertyKey,
      );
      const next = applyMiniBinary(E[pc]!, oldValue, slots[C[pc]!]!);
      slots[D[pc]!] = next;
      writeLocalProperty(
        frame,
        slots[A[pc]!]!,
        slots[B[pc]!] as PropertyKey,
        slots[D[pc]!]!,
      );
      return sp;
    }
    case MINI_OP_PROP_ACCUM_CONST_LOCAL: {
      const oldValue = readLocalPropertyValue(
        frame,
        slots[A[pc]!]!,
        slots[B[pc]!] as PropertyKey,
      );
      const next = applyMiniBinary(D[pc]!, oldValue, pcConst[pc]!);
      slots[C[pc]!] = next;
      writeLocalProperty(
        frame,
        slots[A[pc]!]!,
        slots[B[pc]!] as PropertyKey,
        slots[C[pc]!]!,
      );
      return sp;
    }
    default:
      throw new Error("loop plan: unknown mini op");
  }
}

/** 程序计划新增的寄存器式 mini 指令（Cell 帧）。 */
function execProgramExtraCell(
  op: number,
  pc: number,
  frame: VMFrame,
  A: Int32Array,
  B: Int32Array,
  C: Int32Array,
  D: Int32Array,
  E: Int32Array,
  pcConst: Value[],
  pcConst2: Value[],
  cells: EnvironmentRecord,
  st: Value[],
  sp: number,
  pcKeyPrivate: Uint8Array,
): number {
  void pcConst2;
  switch (op) {
    case MINI_OP_ASSIGN: {
      const cs = cells[B[pc]!]!;
      if (!cs.initialized) throwTdzError();
      const value = cs.value;
      storeCellValue(frame, cells[A[pc]!]!, value);
      break;
    }
    case MINI_OP_BINARY_LOCAL: {
      const cl = cells[B[pc]!]!;
      const cr = cells[C[pc]!]!;
      if (!cl.initialized || !cr.initialized) throwTdzError();
      const l = cl.value;
      const r = cr.value;
      const next = applyMiniBinary(D[pc]!, l, r);
      storeCellValue(frame, cells[A[pc]!]!, next);
      break;
    }
    case MINI_OP_BINARY_CONST_LOCAL: {
      const cs = cells[B[pc]!]!;
      if (!cs.initialized) throwTdzError();
      const next = applyMiniBinary(D[pc]!, cs.value, pcConst[pc]!);
      storeCellValue(frame, cells[A[pc]!]!, next);
      break;
    }
    case MINI_OP_GET_PROPERTY: {
      const key = st[--sp]!;
      const base = st[--sp]!;
      st[sp++] = readMiniProperty(frame, base, key);
      break;
    }
    case MINI_OP_OPTIONAL_GET: {
      const sourceCell = cells[B[pc]!]!;
      if (!sourceCell.initialized) throwTdzError();
      const cur = sourceCell.value;
      const next =
        cur == null
          ? undefined
          : readProp(
              frame,
              cur,
              pcConst[pc] as PropertyKey,
              pcKeyPrivate[pc] === 1,
            );
      storeCellValue(frame, cells[A[pc]!]!, next);
      break;
    }
    case MINI_OP_NULLISH_SELECT: {
      const c = cells[A[pc]!]!;
      if (!c.initialized) throwTdzError();
      if (c.value == null) storeCellValue(frame, c, pcConst[pc]!);
      break;
    }
    default:
      throw new Error("loop plan: unknown mini op");
  }
  return sp;
}

/** 分支 / 属性扩展 mini 指令（Cell 帧）。 */
function execProgramModernCell(
  op: number,
  pc: number,
  frame: VMFrame,
  A: Int32Array,
  B: Int32Array,
  C: Int32Array,
  D: Int32Array,
  E: Int32Array,
  pcConst: Value[],
  pcConst2: Value[],
  cells: EnvironmentRecord,
  st: Value[],
  sp: number,
  pcKeyPrivate: Uint8Array,
): number {
  switch (op) {
    case MINI_OP_JUMP:
      return -(sp * 128 + A[pc]! + 1);
    case MINI_OP_BRANCH_IF_FALSE: {
      const condition = st[--sp]!;
      return condition ? sp : -(sp * 128 + A[pc]! + 1);
    }
    case MINI_OP_BRANCH_CMP: {
      const c1 = cells[A[pc]!]!;
      if (!c1.initialized) throwTdzError();
      const c2 = cells[B[pc]!]!;
      if (!c2.initialized) throwTdzError();
      return applyMiniBinary(C[pc]!, c1.value, c2.value)
        ? sp
        : -(sp * 128 + D[pc]! + 1);
    }
    case MINI_OP_BRANCH_CMP_CONST: {
      const c = cells[A[pc]!]!;
      if (!c.initialized) throwTdzError();
      return applyMiniBinary(B[pc]!, c.value, pcConst[pc]!)
        ? sp
        : -(sp * 128 + D[pc]! + 1);
    }
    case MINI_OP_GET_PROPERTY_DYNAMIC: {
      const baseCell = cells[A[pc]!]!;
      if (!baseCell.initialized) throwTdzError();
      const keyCell = cells[B[pc]!]!;
      if (!keyCell.initialized) throwTdzError();
      st[sp++] = readMiniProperty(frame, baseCell.value, keyCell.value);
      return sp;
    }
    case MINI_OP_GET_PROPERTY_CONST: {
      const base = st[--sp]!;
      st[sp++] = readProp(
        frame,
        base,
        pcConst[pc] as PropertyKey,
        pcKeyPrivate[pc] === 1,
      );
      return sp;
    }
    case MINI_OP_GET_PROPERTY_LOCAL_CONST: {
      const baseCell = cells[A[pc]!]!;
      if (!baseCell.initialized) throwTdzError();
      st[sp++] = readProp(
        frame,
        baseCell.value,
        pcConst[pc] as PropertyKey,
        pcKeyPrivate[pc] === 1,
      );
      return sp;
    }
    case MINI_OP_ACCUM_INDEX_LOCAL: {
      const targetCell = cells[A[pc]!]!;
      const baseCell = cells[B[pc]!]!;
      const indexCell = cells[C[pc]!]!;
      if (
        !targetCell.initialized ||
        !baseCell.initialized ||
        !indexCell.initialized
      ) {
        throwTdzError();
      }
      const next = applyMiniBinary(
        D[pc]!,
        targetCell.value,
        readIndexValue(frame, baseCell.value, indexCell.value),
      );
      writeAccumCell(frame, targetCell, next);
      return sp;
    }
    case MINI_OP_BINARY_LEFT_CONST_LOCAL: {
      const srcCell = cells[B[pc]!]!;
      if (!srcCell.initialized) throwTdzError();
      const next = applyMiniBinary(D[pc]!, pcConst[pc]!, srcCell.value);
      storeCellValue(frame, cells[A[pc]!]!, next);
      return sp;
    }
    case MINI_OP_ACCUM_NESTED_DEEP: {
      const ca = cells[B[pc]!]!;
      const cb = cells[C[pc]!]!;
      if (!ca.initialized || !cb.initialized) throwTdzError();
      const a = ca.value;
      const b = cb.value;
      const packed = E[pc]!;
      const inner2 = applyMiniBinary((packed >> 5) & 31, b, pcConst[pc]!);
      const cd = cells[A[pc]!]!;
      if (!cd.initialized) throwTdzError();
      const inner = applyMiniBinary(packed & 31, a, inner2);
      const next = applyMiniBinary((packed >> 10) & 31, cd.value, inner);
      storeCellValue(frame, cd, next);
      return sp;
    }
    case MINI_OP_ACCUM_NESTED_LEFT_CONST: {
      const cd = cells[A[pc]!]!;
      if (!cd.initialized) throwTdzError();
      const ca = cells[B[pc]!]!;
      if (!ca.initialized) throwTdzError();
      const d = cd.value;
      const a = ca.value;
      const packed = E[pc]!;
      const inner = applyMiniBinary(packed & 31, pcConst[pc]!, a);
      const mid = applyMiniBinary((packed >> 5) & 31, inner, pcConst2[pc]!);
      const next = applyMiniBinary((packed >> 10) & 31, d, mid);
      storeCellValue(frame, cd, next);
      return sp;
    }
    case MINI_OP_SET_PROPERTY_LOCAL: {
      const objCell = cells[A[pc]!]!;
      if (!objCell.initialized) throwTdzError();
      const keyCell = cells[B[pc]!]!;
      if (!keyCell.initialized) throwTdzError();
      const valueCell = cells[C[pc]!]!;
      if (!valueCell.initialized) throwTdzError();
      writeLocalProperty(
        frame,
        objCell.value,
        keyCell.value as PropertyKey,
        valueCell.value,
      );
      return sp;
    }
    case MINI_OP_SET_PROPERTY_LOCAL_CONST: {
      const objCell = cells[A[pc]!]!;
      if (!objCell.initialized) throwTdzError();
      const valueCell = cells[B[pc]!]!;
      if (!valueCell.initialized) throwTdzError();
      const key = pcConst[pc] as PropertyKey;
      if (pcKeyPrivate[pc] === 1) {
        writeLocalProperty(frame, objCell.value, key, valueCell.value);
      } else {
        writePlainPropertyValue(frame, objCell.value, key, valueCell.value);
      }
      return sp;
    }
    case MINI_OP_SET_PROPERTY_CONST_LOCAL: {
      const objCell = cells[A[pc]!]!;
      if (!objCell.initialized) throwTdzError();
      const key = pcConst[pc] as PropertyKey;
      const value = pcConst2[pc]!;
      if (pcKeyPrivate[pc] === 1) {
        writeLocalProperty(frame, objCell.value, key, value);
      } else {
        writePlainPropertyValue(frame, objCell.value, key, value);
      }
      return sp;
    }
    case MINI_OP_PROP_ACCUM_LOCAL: {
      const objCell = cells[A[pc]!]!;
      if (!objCell.initialized) throwTdzError();
      const keyCell = cells[B[pc]!]!;
      if (!keyCell.initialized) throwTdzError();
      const oldValue = readLocalPropertyValue(
        frame,
        objCell.value,
        keyCell.value as PropertyKey,
      );
      const sourceCell = cells[C[pc]!]!;
      if (!sourceCell.initialized) throwTdzError();
      const next = applyMiniBinary(E[pc]!, oldValue, sourceCell.value);
      const resultCell = cells[D[pc]!]!;
      writeAccumCell(frame, resultCell, next);
      if (!objCell.initialized) throwTdzError();
      if (!keyCell.initialized) throwTdzError();
      if (!resultCell.initialized) throwTdzError();
      writeLocalProperty(
        frame,
        objCell.value,
        keyCell.value as PropertyKey,
        resultCell.value,
      );
      return sp;
    }
    case MINI_OP_PROP_ACCUM_CONST_LOCAL: {
      const objCell = cells[A[pc]!]!;
      if (!objCell.initialized) throwTdzError();
      const keyCell = cells[B[pc]!]!;
      if (!keyCell.initialized) throwTdzError();
      const oldValue = readLocalPropertyValue(
        frame,
        objCell.value,
        keyCell.value as PropertyKey,
      );
      const next = applyMiniBinary(D[pc]!, oldValue, pcConst[pc]!);
      const resultCell = cells[C[pc]!]!;
      writeAccumCell(frame, resultCell, next);
      if (!objCell.initialized) throwTdzError();
      if (!keyCell.initialized) throwTdzError();
      if (!resultCell.initialized) throwTdzError();
      writeLocalProperty(
        frame,
        objCell.value,
        keyCell.value as PropertyKey,
        resultCell.value,
      );
      return sp;
    }
    default:
      throw new Error("loop plan: unknown mini op");
  }
}

/** 打开一个内层解构迭代器：内建未篡改数组走快速迭代器，其余走协议。 */
function openPatternIterator(value: Value): Value {
  if (isUntamperedArrayIterator(value)) {
    return makeFastIterator(value as unknown as Value[]);
  }
  const method = Reflect.get(Object(value), Symbol.iterator);
  return Reflect.apply(method, value, EMPTY_ARGS);
}

/** 正常完成时的 IteratorClose：调用 return()，错误向上传播。 */
function closePatternIterator(iterator: Value): void {
  const method = Reflect.get(Object(iterator), "return");
  if (method === undefined || method === null) return;
  if (typeof method !== "function") {
    throw new TypeError("Byteveil VM: iterator return method is not callable");
  }
  const result = Reflect.apply(method, iterator, EMPTY_ARGS);
  if (
    result === null ||
    (typeof result !== "object" && typeof result !== "function")
  ) {
    throw new TypeError(
      "Byteveil VM: iterator return method did not return an object",
    );
  }
}

/**
 * 按简单数组模式逐项解构：与展开的 iterator-init / iterator-step-value /
 * iterator-close-if-not-done 及 throw 处理器链保持相同的关闭顺序。next()
 * 调用自身抛错时不关闭内层迭代器；其余解构错误以 throw 完成关闭内层迭代器
 * 并吞掉关闭错误；正常完成时若未耗尽则调用 return() 且传播其错误。
 */
function destructureArrayPattern(
  value: Value,
  bindings: readonly number[],
  frame: VMFrame,
  write: (slot: number, value: Value) => void,
): void {
  let inner: Value | undefined;
  let innerDone: Value = false;
  let skipClose = false;
  try {
    inner = openPatternIterator(value);
    for (let k = 0; k < bindings.length; k++) {
      let done: Value;
      let item: Value;
      if (isFastIterator(inner)) {
        const idx = inner.idx++;
        if (idx < inner.arr.length) {
          item = inner.arr[idx];
          done = false;
        } else {
          item = undefined;
          done = true;
        }
      } else {
        const next = Reflect.get(Object(inner), "next");
        skipClose = true;
        const result = Reflect.apply(next as any, inner, EMPTY_ARGS);
        skipClose = false;
        done = readIndexValue(frame, result, "done");
        item = done ? undefined : readIndexValue(frame, result, "value");
      }
      innerDone = done;
      write(bindings[k]!, item);
    }
  } catch (err) {
    if (inner !== undefined && !skipClose) closeIteratorForThrow(inner);
    throw err;
  }
  if (!innerDone) closePatternIterator(inner);
}

/** 预取程序计划每条指令用到的常量与私有键标志。 */
function prepareProgramConstants(program: DecodedLoopProgram): {
  pcConst: Value[];
  pcConst2: Value[];
  pcKeyPrivate: Uint8Array;
} {
  const { ops, a: A, b: B, c: C, d: D, e: E, consts } = program;
  const opCount = ops.length;
  const pcConst: Value[] = new Array<Value>(opCount);
  const pcConst2: Value[] = new Array<Value>(opCount);
  const pcKeyPrivate = new Uint8Array(opCount);
  const markPrivateKey = (pc: number, keyValue: Value): void => {
    pcKeyPrivate[pc] =
      typeof keyValue === "string" && isPrivateKeyString(keyValue) ? 1 : 0;
  };
  for (let pc = 0; pc < opCount; pc++) {
    switch (ops[pc]!) {
      case MINI_OP_PUSH:
        pcConst[pc] = consts[A[pc]!]!;
        break;
      case MINI_OP_BINARY_CONST:
        pcConst[pc] = consts[B[pc]!]!;
        break;
      case MINI_OP_BINARY_CONST_LOCAL:
      case MINI_OP_ACCUM_NESTED_CONST:
      case MINI_OP_BINARY_LEFT_CONST_LOCAL:
        pcConst[pc] = consts[C[pc]!]!;
        break;
      case MINI_OP_ACCUM_NESTED_DEEP:
        pcConst[pc] = consts[D[pc]!]!;
        break;
      case MINI_OP_ACCUM_NESTED_LEFT_CONST:
        pcConst[pc] = consts[C[pc]!]!;
        pcConst2[pc] = consts[D[pc]!]!;
        break;
      case MINI_OP_OPTIONAL_GET: {
        const keyValue = consts[C[pc]!]!;
        pcConst[pc] = keyValue;
        markPrivateKey(pc, keyValue);
        break;
      }
      case MINI_OP_NULLISH_SELECT:
        pcConst[pc] = consts[B[pc]!]!;
        break;
      case MINI_OP_BRANCH_CMP_CONST:
        pcConst[pc] = consts[C[pc]!]!;
        break;
      case MINI_OP_GET_PROPERTY_CONST:
      case MINI_OP_GET_PROPERTY_LOCAL_CONST: {
        const keyValue = consts[B[pc]!]!;
        pcConst[pc] = keyValue;
        markPrivateKey(pc, keyValue);
        break;
      }
      case MINI_OP_ACCUM_CONST:
      case MINI_OP_ACCUM_MUL_CONST:
        pcConst[pc] = consts[C[pc]!]!;
        break;
      case MINI_OP_SET_PROPERTY_LOCAL_CONST: {
        const keyValue = consts[C[pc]!]!;
        pcConst[pc] = keyValue;
        markPrivateKey(pc, keyValue);
        break;
      }
      case MINI_OP_SET_PROPERTY_CONST_LOCAL: {
        const keyValue = consts[B[pc]!]!;
        pcConst[pc] = keyValue;
        pcConst2[pc] = consts[C[pc]!]!;
        markPrivateKey(pc, keyValue);
        break;
      }
      case MINI_OP_PROP_ACCUM_CONST_LOCAL:
        pcConst[pc] = consts[E[pc]!]!;
        break;
      default:
        break;
    }
  }
  return { pcConst, pcConst2, pcKeyPrivate };
}

/** 执行一次 for-of 解构循环体 mini 程序（平坦帧）。 */
function runForOfBodyFlat(
  program: DecodedLoopProgram,
  pcConst: Value[],
  pcConst2: Value[],
  pcKeyPrivate: Uint8Array,
  frame: VMFrame,
  slots: Value[],
): void {
  const ops = program.ops;
  const A = program.a;
  const B = program.b;
  const C = program.c;
  const D = program.d;
  const E = program.e;
  const tables = program.tables;
  const opCount = ops.length;
  const st: Value[] = new Array<Value>(program.maxStack);
  let sp = 0;
  for (let pc = 0; pc < opCount; pc++) {
    switch (ops[pc]!) {
      case MINI_OP_LOAD:
        st[sp++] = slots[A[pc]!]!;
        break;
      case MINI_OP_LOAD2:
        st[sp++] = slots[A[pc]!]!;
        st[sp++] = slots[B[pc]!]!;
        break;
      case MINI_OP_PUSH:
        st[sp++] = pcConst[pc]!;
        break;
      case MINI_OP_STORE:
        slots[A[pc]!] = st[--sp]!;
        break;
      case MINI_OP_BINARY: {
        const r = st[--sp]!;
        const l = st[--sp]!;
        switch (A[pc]!) {
          case MINI_BIN_ADD:
            st[sp++] = (l as any) + (r as any);
            break;
          case MINI_BIN_SUB:
            st[sp++] = (l as any) - (r as any);
            break;
          case MINI_BIN_MUL:
            st[sp++] = (l as any) * (r as any);
            break;
          case MINI_BIN_DIV:
            st[sp++] = (l as any) / (r as any);
            break;
          case MINI_BIN_MOD:
            st[sp++] = (l as any) % (r as any);
            break;
          case MINI_BIN_POW:
            st[sp++] = (l as any) ** (r as any);
            break;
          case MINI_BIN_BIT_AND:
            st[sp++] = (l as any) & (r as any);
            break;
          case MINI_BIN_BIT_OR:
            st[sp++] = (l as any) | (r as any);
            break;
          case MINI_BIN_BIT_XOR:
            st[sp++] = (l as any) ^ (r as any);
            break;
          case MINI_BIN_SHL:
            st[sp++] = (l as any) << (r as any);
            break;
          case MINI_BIN_SHR:
            st[sp++] = (l as any) >> (r as any);
            break;
          case MINI_BIN_USHR:
            st[sp++] = (l as any) >>> (r as any);
            break;
          default:
            st[sp++] = applyMiniBinary(A[pc]!, l, r);
            break;
        }
        break;
      }
      case MINI_OP_BINARY_CONST: {
        const l = st[--sp]!;
        const r = pcConst[pc]!;
        switch (A[pc]!) {
          case MINI_BIN_ADD:
            st[sp++] = (l as any) + (r as any);
            break;
          case MINI_BIN_SUB:
            st[sp++] = (l as any) - (r as any);
            break;
          case MINI_BIN_MUL:
            st[sp++] = (l as any) * (r as any);
            break;
          case MINI_BIN_DIV:
            st[sp++] = (l as any) / (r as any);
            break;
          case MINI_BIN_MOD:
            st[sp++] = (l as any) % (r as any);
            break;
          case MINI_BIN_POW:
            st[sp++] = (l as any) ** (r as any);
            break;
          case MINI_BIN_BIT_AND:
            st[sp++] = (l as any) & (r as any);
            break;
          case MINI_BIN_BIT_OR:
            st[sp++] = (l as any) | (r as any);
            break;
          case MINI_BIN_BIT_XOR:
            st[sp++] = (l as any) ^ (r as any);
            break;
          case MINI_BIN_SHL:
            st[sp++] = (l as any) << (r as any);
            break;
          case MINI_BIN_SHR:
            st[sp++] = (l as any) >> (r as any);
            break;
          case MINI_BIN_USHR:
            st[sp++] = (l as any) >>> (r as any);
            break;
          default:
            st[sp++] = applyMiniBinary(A[pc]!, l, r);
            break;
        }
        break;
      }
      case MINI_OP_UNARY:
        st[sp - 1] = applyMiniUnary(A[pc]!, st[sp - 1]!);
        break;
      case MINI_OP_ACCUM_LOCAL: {
        const a = A[pc]!;
        const b = B[pc]!;
        slots[a] = applyMiniBinary(C[pc]!, slots[a]!, slots[b]!);
        break;
      }
      case MINI_OP_ACCUM_CONST: {
        const a = A[pc]!;
        slots[a] = applyMiniBinary(B[pc]!, slots[a]!, pcConst[pc]!);
        break;
      }
      case MINI_OP_ACCUM_MUL_CONST: {
        const a = A[pc]!;
        const b = B[pc]!;
        slots[a] = (slots[a] as any) + (slots[b] as any) * (pcConst[pc] as any);
        break;
      }
      case MINI_OP_INC: {
        const a = A[pc]!;
        const delta = B[pc]!;
        const cur = slots[a]!;
        if (typeof cur === "number") {
          slots[a] = cur + delta;
        } else {
          const num = toNumeric(cur);
          slots[a] =
            typeof num === "bigint"
              ? num + (delta === 1 ? 1n : -1n)
              : num + delta;
        }
        break;
      }
      case MINI_OP_RESOLVE_SPREAD: {
        const count = A[pc]!;
        if (!hasDefaultArrayIterator()) {
          const start = sp - count;
          const values = st.slice(start, sp);
          const spread = [...values];
          for (let k = 0; k < count; k++) st[start + k] = spread[k]!;
        }
        break;
      }
      case MINI_OP_SWITCH_ACCUM: {
        const table = tables![C[pc]!]!;
        const discriminant = st[--sp]!;
        let delta: Value;
        let matched = false;
        if (typeof discriminant === "number" && discriminant >= table.min) {
          const idx = discriminant - table.min;
          if (idx < table.values.length && idx === (idx | 0)) {
            delta = table.values[idx] as Value;
            matched = true;
          }
        }
        if (!matched) delta = table.defaultValue as Value;
        const a = A[pc]!;
        slots[a] = applyMiniBinary(B[pc]!, slots[a]!, delta);
        break;
      }
      case MINI_OP_ACCUM_NESTED: {
        const d = slots[A[pc]!]!;
        const a = slots[B[pc]!]!;
        const b = slots[C[pc]!]!;
        const inner = applyMiniBinary(D[pc]!, a, b);
        slots[A[pc]!] = applyMiniBinary(E[pc]!, d, inner);
        break;
      }
      case MINI_OP_ACCUM_NESTED_CONST: {
        const d = slots[A[pc]!]!;
        const a = slots[B[pc]!]!;
        const inner = applyMiniBinary(D[pc]!, a, pcConst[pc]!);
        slots[A[pc]!] = applyMiniBinary(E[pc]!, d, inner);
        break;
      }
      case MINI_OP_ACCUM_NESTED3: {
        const d = slots[A[pc]!]!;
        const a = slots[B[pc]!]!;
        const b = slots[C[pc]!]!;
        const packed = E[pc]!;
        const inner = applyMiniBinary(packed & 31, a, b);
        const c = slots[D[pc]!]!;
        const mid = applyMiniBinary((packed >> 5) & 31, inner, c);
        slots[A[pc]!] = applyMiniBinary((packed >> 10) & 31, d, mid);
        break;
      }
      default: {
        const op = ops[pc]!;
        if (op >= MINI_OP_JUMP) {
          const res = execProgramModernFlat(
            op,
            pc,
            A,
            B,
            C,
            D,
            E,
            pcConst,
            pcConst2,
            slots,
            st,
            sp,
            frame,
            pcKeyPrivate,
          );
          if (res >= 0) {
            sp = res;
          } else {
            const encoded = -res - 1;
            sp = encoded >> 7;
            pc = (encoded & 127) - 1;
          }
        } else {
          sp = execProgramExtraFlat(
            op,
            pc,
            A,
            B,
            C,
            D,
            E,
            pcConst,
            pcConst2,
            slots,
            st,
            sp,
            frame,
            pcKeyPrivate,
          );
        }
        break;
      }
    }
  }
}

/** 执行一次 for-of 解构循环体 mini 程序（Cell 帧）。 */
function runForOfBodyCell(
  program: DecodedLoopProgram,
  pcConst: Value[],
  pcConst2: Value[],
  pcKeyPrivate: Uint8Array,
  frame: VMFrame,
  cells: EnvironmentRecord,
): void {
  const ops = program.ops;
  const A = program.a;
  const B = program.b;
  const C = program.c;
  const D = program.d;
  const E = program.e;
  const tables = program.tables;
  const opCount = ops.length;
  const st: Value[] = new Array<Value>(program.maxStack);
  let sp = 0;
  for (let pc = 0; pc < opCount; pc++) {
    switch (ops[pc]!) {
      case MINI_OP_LOAD: {
        const c = cells[A[pc]!]!;
        if (!c.initialized) throwTdzError();
        st[sp++] = c.value;
        break;
      }
      case MINI_OP_LOAD2: {
        const c1 = cells[A[pc]!]!;
        const c2 = cells[B[pc]!]!;
        if (!c1.initialized || !c2.initialized) throwTdzError();
        st[sp++] = c1.value;
        st[sp++] = c2.value;
        break;
      }
      case MINI_OP_PUSH:
        st[sp++] = pcConst[pc]!;
        break;
      case MINI_OP_STORE: {
        const value = st[--sp]!;
        const c = cells[A[pc]!]!;
        if (c.constant === true) throwConstAssignError();
        if (c.fnNameBinding === true) {
          if (frame.strict) throwConstAssignError();
        } else {
          if (c.tdz === true && !c.initialized) throwTdzError();
          c.value = value;
          c.initialized = true;
        }
        break;
      }
      case MINI_OP_BINARY: {
        const r = st[--sp]!;
        const l = st[--sp]!;
        st[sp++] = applyMiniBinary(A[pc]!, l, r);
        break;
      }
      case MINI_OP_BINARY_CONST: {
        const l = st[--sp]!;
        st[sp++] = applyMiniBinary(A[pc]!, l, pcConst[pc]!);
        break;
      }
      case MINI_OP_UNARY:
        st[sp - 1] = applyMiniUnary(A[pc]!, st[sp - 1]!);
        break;
      case MINI_OP_ACCUM_LOCAL: {
        const ca = cells[A[pc]!]!;
        const cb = cells[B[pc]!]!;
        if (!ca.initialized || !cb.initialized) throwTdzError();
        const next = applyMiniBinary(C[pc]!, ca.value, cb.value);
        writeAccumCell(frame, ca, next);
        break;
      }
      case MINI_OP_ACCUM_CONST: {
        const c = cells[A[pc]!]!;
        if (!c.initialized) throwTdzError();
        const next = applyMiniBinary(B[pc]!, c.value, pcConst[pc]!);
        writeAccumCell(frame, c, next);
        break;
      }
      case MINI_OP_ACCUM_MUL_CONST: {
        const ct = cells[A[pc]!]!;
        const cf = cells[B[pc]!]!;
        if (!ct.initialized || !cf.initialized) throwTdzError();
        const next =
          (ct.value as any) + (cf.value as any) * (pcConst[pc] as any);
        writeAccumCell(frame, ct, next);
        break;
      }
      case MINI_OP_INC: {
        const c = cells[A[pc]!]!;
        if (!c.initialized) throwTdzError();
        const num = toNumeric(c.value);
        if (c.constant === true) throwConstAssignError();
        if (c.fnNameBinding === true) {
          if (frame.strict) throwConstAssignError();
        } else if (c.tdz === true && !c.initialized) {
          throwTdzError();
        } else {
          const delta = B[pc]!;
          c.value =
            typeof num === "bigint"
              ? num + (delta === 1 ? 1n : -1n)
              : num + delta;
          c.initialized = true;
        }
        break;
      }
      case MINI_OP_RESOLVE_SPREAD: {
        const count = A[pc]!;
        if (!hasDefaultArrayIterator()) {
          const start = sp - count;
          const values = st.slice(start, sp);
          const spread = [...values];
          for (let k = 0; k < count; k++) st[start + k] = spread[k]!;
        }
        break;
      }
      case MINI_OP_SWITCH_ACCUM: {
        const table = tables![C[pc]!]!;
        const discriminant = st[--sp]!;
        let delta: Value;
        let matched = false;
        if (typeof discriminant === "number" && discriminant >= table.min) {
          const idx = discriminant - table.min;
          if (idx < table.values.length && idx === (idx | 0)) {
            delta = table.values[idx] as Value;
            matched = true;
          }
        }
        if (!matched) delta = table.defaultValue as Value;
        const c = cells[A[pc]!]!;
        if (!c.initialized) throwTdzError();
        const next = applyMiniBinary(B[pc]!, c.value, delta);
        writeAccumCell(frame, c, next);
        break;
      }
      case MINI_OP_ACCUM_NESTED: {
        const cd = cells[A[pc]!]!;
        const ca = cells[B[pc]!]!;
        const cb = cells[C[pc]!]!;
        if (!cd.initialized || !ca.initialized || !cb.initialized) {
          throwTdzError();
        }
        const d = cd.value;
        const a = ca.value;
        const b = cb.value;
        const inner = applyMiniBinary(D[pc]!, a, b);
        const next = applyMiniBinary(E[pc]!, d, inner);
        storeCellValue(frame, cd, next);
        break;
      }
      case MINI_OP_ACCUM_NESTED_CONST: {
        const cd = cells[A[pc]!]!;
        const ca = cells[B[pc]!]!;
        if (!cd.initialized || !ca.initialized) throwTdzError();
        const d = cd.value;
        const a = ca.value;
        const inner = applyMiniBinary(D[pc]!, a, pcConst[pc]!);
        const next = applyMiniBinary(E[pc]!, d, inner);
        storeCellValue(frame, cd, next);
        break;
      }
      case MINI_OP_ACCUM_NESTED3: {
        const cd = cells[A[pc]!]!;
        const ca = cells[B[pc]!]!;
        const cb = cells[C[pc]!]!;
        if (!cd.initialized || !ca.initialized || !cb.initialized) {
          throwTdzError();
        }
        const d = cd.value;
        const a = ca.value;
        const b = cb.value;
        const packed = E[pc]!;
        const inner = applyMiniBinary(packed & 31, a, b);
        const cc = cells[D[pc]!]!;
        if (!cc.initialized) throwTdzError();
        const cVal = cc.value;
        const mid = applyMiniBinary((packed >> 5) & 31, inner, cVal);
        const next = applyMiniBinary((packed >> 10) & 31, d, mid);
        storeCellValue(frame, cd, next);
        break;
      }
      default: {
        const op = ops[pc]!;
        if (op >= MINI_OP_JUMP) {
          const res = execProgramModernCell(
            op,
            pc,
            frame,
            A,
            B,
            C,
            D,
            E,
            pcConst,
            pcConst2,
            cells,
            st,
            sp,
            pcKeyPrivate,
          );
          if (res >= 0) {
            sp = res;
          } else {
            const encoded = -res - 1;
            sp = encoded >> 7;
            pc = (encoded & 127) - 1;
          }
        } else {
          sp = execProgramExtraCell(
            op,
            pc,
            frame,
            A,
            B,
            C,
            D,
            E,
            pcConst,
            pcConst2,
            cells,
            st,
            sp,
            pcKeyPrivate,
          );
        }
        break;
      }
    }
  }
}

/** 构造某个计划对应的专用执行器。 */
export function compileLoopPlan(plan: DecodedLoopPlan): LoopPlanRunner {
  const kind = plan.kind;
  const precheck = plan.precheck;
  const targetSlot = plan.target;
  const firstSlot = plan.first;
  const indexSlot = plan.index;
  const boundSlot = plan.bound;
  const baseSlot = plan.base;
  const arrSlot = plan.arr;
  const bindingSlot = plan.binding;
  const operator = plan.operator;
  const constant = plan.value;
  const key = constant as PropertyKey;
  const isPrivate =
    kind === LOOP_PLAN_ACCUM_INDEX ? isPrivateKeyString(key) : false;

  if (kind === LOOP_PLAN_PROGRAM) {
    const program = plan.program!;
    const ops = program.ops;
    const A = program.a;
    const B = program.b;
    const C = program.c;
    const D = program.d;
    const E = program.e;
    const tables = program.tables;
    const opCount = ops.length;
    const step = plan.step;
    const compare = plan.compare;
    const boundKind = plan.boundKind;
    const boundSlot = plan.boundSlot;
    const boundConst = plan.boundValue;
    const boundBase = plan.boundBase;
    const boundKey = plan.boundKey as PropertyKey;
    const boundKey2 = plan.boundKey2 as PropertyKey;
    const boundPrivate =
      (boundKind === 2 || boundKind === 3) &&
      isPrivateKeyString(boundKey as Value);
    const boundPrivate2 =
      boundKind === 3 && isPrivateKeyString(boundKey2 as Value);
    /** 两级属性链上界读取：先读 base[k1] 再读 [k2]（保持 getter 顺序）。 */
    const readBoundChain = (frame: VMFrame, base: Value): Value => {
      const mid = readProp(frame, base, boundKey, boundPrivate);
      return readProp(frame, mid, boundKey2, boundPrivate2);
    };
    const { pcConst, pcConst2, pcKeyPrivate } =
      prepareProgramConstants(program);

    const runFlat = (
      frame: VMFrame,
      env: readonly Value[],
      isCellEnv: boolean,
    ): void => {
      void isCellEnv;
      const slots = env as unknown as Value[];
      const st: Value[] = new Array<Value>(program.maxStack);
      if (precheck) {
        const idxNow = slots[indexSlot]!;
        let boundNow: Value;
        if (boundKind === 0) boundNow = slots[boundSlot]!;
        else if (boundKind === 1) boundNow = boundConst;
        else if (boundKind === 2) {
          boundNow = readProp(frame, slots[boundBase]!, boundKey, boundPrivate);
        } else {
          boundNow = readBoundChain(frame, slots[boundBase]!);
        }
        let ok: boolean;
        switch (compare) {
          case LOOP_CMP_LT:
            ok = (idxNow as any) < (boundNow as any);
            break;
          case LOOP_CMP_LE:
            ok = (idxNow as any) <= (boundNow as any);
            break;
          case LOOP_CMP_GT:
            ok = (idxNow as any) > (boundNow as any);
            break;
          case LOOP_CMP_GE:
            ok = (idxNow as any) >= (boundNow as any);
            break;
          case LOOP_CMP_SEQ:
            ok = idxNow === boundNow;
            break;
          case LOOP_CMP_SNE:
            ok = idxNow !== boundNow;
            break;
          case LOOP_CMP_EQ:
            ok = (idxNow as any) == (boundNow as any);
            break;
          default:
            ok = (idxNow as any) != (boundNow as any);
            break;
        }
        if (!ok) return;
      }
      for (;;) {
        let sp = 0;
        for (let pc = 0; pc < opCount; pc++) {
          switch (ops[pc]!) {
            case MINI_OP_LOAD:
              st[sp++] = slots[A[pc]!]!;
              break;
            case MINI_OP_LOAD2:
              st[sp++] = slots[A[pc]!]!;
              st[sp++] = slots[B[pc]!]!;
              break;
            case MINI_OP_PUSH:
              st[sp++] = pcConst[pc]!;
              break;
            case MINI_OP_STORE:
              slots[A[pc]!] = st[--sp]!;
              break;
            case MINI_OP_BINARY: {
              const r = st[--sp]!;
              const l = st[--sp]!;
              switch (A[pc]!) {
                case MINI_BIN_ADD:
                  st[sp++] = (l as any) + (r as any);
                  break;
                case MINI_BIN_SUB:
                  st[sp++] = (l as any) - (r as any);
                  break;
                case MINI_BIN_MUL:
                  st[sp++] = (l as any) * (r as any);
                  break;
                case MINI_BIN_DIV:
                  st[sp++] = (l as any) / (r as any);
                  break;
                case MINI_BIN_MOD:
                  st[sp++] = (l as any) % (r as any);
                  break;
                case MINI_BIN_POW:
                  st[sp++] = (l as any) ** (r as any);
                  break;
                case MINI_BIN_BIT_AND:
                  st[sp++] = (l as any) & (r as any);
                  break;
                case MINI_BIN_BIT_OR:
                  st[sp++] = (l as any) | (r as any);
                  break;
                case MINI_BIN_BIT_XOR:
                  st[sp++] = (l as any) ^ (r as any);
                  break;
                case MINI_BIN_SHL:
                  st[sp++] = (l as any) << (r as any);
                  break;
                case MINI_BIN_SHR:
                  st[sp++] = (l as any) >> (r as any);
                  break;
                case MINI_BIN_USHR:
                  st[sp++] = (l as any) >>> (r as any);
                  break;
                default:
                  st[sp++] = applyMiniBinary(A[pc]!, l, r);
                  break;
              }
              break;
            }
            case MINI_OP_BINARY_CONST: {
              const l = st[--sp]!;
              const r = pcConst[pc]!;
              switch (A[pc]!) {
                case MINI_BIN_ADD:
                  st[sp++] = (l as any) + (r as any);
                  break;
                case MINI_BIN_SUB:
                  st[sp++] = (l as any) - (r as any);
                  break;
                case MINI_BIN_MUL:
                  st[sp++] = (l as any) * (r as any);
                  break;
                case MINI_BIN_DIV:
                  st[sp++] = (l as any) / (r as any);
                  break;
                case MINI_BIN_MOD:
                  st[sp++] = (l as any) % (r as any);
                  break;
                case MINI_BIN_POW:
                  st[sp++] = (l as any) ** (r as any);
                  break;
                case MINI_BIN_BIT_AND:
                  st[sp++] = (l as any) & (r as any);
                  break;
                case MINI_BIN_BIT_OR:
                  st[sp++] = (l as any) | (r as any);
                  break;
                case MINI_BIN_BIT_XOR:
                  st[sp++] = (l as any) ^ (r as any);
                  break;
                case MINI_BIN_SHL:
                  st[sp++] = (l as any) << (r as any);
                  break;
                case MINI_BIN_SHR:
                  st[sp++] = (l as any) >> (r as any);
                  break;
                case MINI_BIN_USHR:
                  st[sp++] = (l as any) >>> (r as any);
                  break;
                default:
                  st[sp++] = applyMiniBinary(A[pc]!, l, r);
                  break;
              }
              break;
            }
            case MINI_OP_UNARY:
              st[sp - 1] = applyMiniUnary(A[pc]!, st[sp - 1]!);
              break;
            case MINI_OP_ACCUM_LOCAL: {
              const a = A[pc]!;
              const b = B[pc]!;
              slots[a] = applyMiniBinary(C[pc]!, slots[a]!, slots[b]!);
              break;
            }
            case MINI_OP_ACCUM_CONST: {
              const a = A[pc]!;
              slots[a] = applyMiniBinary(B[pc]!, slots[a]!, pcConst[pc]!);
              break;
            }
            case MINI_OP_ACCUM_MUL_CONST: {
              const a = A[pc]!;
              const b = B[pc]!;
              slots[a] =
                (slots[a] as any) + (slots[b] as any) * (pcConst[pc] as any);
              break;
            }
            case MINI_OP_INC: {
              const a = A[pc]!;
              const delta = B[pc]!;
              const cur = slots[a]!;
              if (typeof cur === "number") {
                slots[a] = cur + delta;
              } else {
                const num = toNumeric(cur);
                slots[a] =
                  typeof num === "bigint"
                    ? num + (delta === 1 ? 1n : -1n)
                    : num + delta;
              }
              break;
            }
            case MINI_OP_RESOLVE_SPREAD: {
              const count = A[pc]!;
              if (!hasDefaultArrayIterator()) {
                const start = sp - count;
                const values = st.slice(start, sp);
                const spread = [...values];
                for (let k = 0; k < count; k++) st[start + k] = spread[k]!;
              }
              break;
            }
            case MINI_OP_SWITCH_ACCUM: {
              const table = tables![C[pc]!]!;
              const discriminant = st[--sp]!;
              let delta: Value;
              let matched = false;
              if (
                typeof discriminant === "number" &&
                discriminant >= table.min
              ) {
                const idx = discriminant - table.min;
                if (idx < table.values.length && idx === (idx | 0)) {
                  delta = table.values[idx] as Value;
                  matched = true;
                }
              }
              if (!matched) delta = table.defaultValue as Value;
              const a = A[pc]!;
              slots[a] = applyMiniBinary(B[pc]!, slots[a]!, delta);
              break;
            }
            case MINI_OP_ACCUM_NESTED: {
              const d = slots[A[pc]!]!;
              const a = slots[B[pc]!]!;
              const b = slots[C[pc]!]!;
              const inner = applyMiniBinary(D[pc]!, a, b);
              slots[A[pc]!] = applyMiniBinary(E[pc]!, d, inner);
              break;
            }
            case MINI_OP_ACCUM_NESTED_CONST: {
              const d = slots[A[pc]!]!;
              const a = slots[B[pc]!]!;
              const inner = applyMiniBinary(D[pc]!, a, pcConst[pc]!);
              slots[A[pc]!] = applyMiniBinary(E[pc]!, d, inner);
              break;
            }
            case MINI_OP_ACCUM_NESTED3: {
              const d = slots[A[pc]!]!;
              const a = slots[B[pc]!]!;
              const b = slots[C[pc]!]!;
              const packed = E[pc]!;
              const inner = applyMiniBinary(packed & 31, a, b);
              const c = slots[D[pc]!]!;
              const mid = applyMiniBinary((packed >> 5) & 31, inner, c);
              slots[A[pc]!] = applyMiniBinary((packed >> 10) & 31, d, mid);
              break;
            }
            case MINI_OP_BINARY_LEFT_CONST_LOCAL:
              slots[A[pc]!] = applyMiniBinary(
                D[pc]!,
                pcConst[pc]!,
                slots[B[pc]!]!,
              );
              break;
            case MINI_OP_ACCUM_NESTED_DEEP: {
              const a = slots[B[pc]!]!;
              const b = slots[C[pc]!]!;
              const packed = E[pc]!;
              const inner2 = applyMiniBinary(
                (packed >> 5) & 31,
                b,
                pcConst[pc]!,
              );
              const d = slots[A[pc]!]!;
              const inner = applyMiniBinary(packed & 31, a, inner2);
              slots[A[pc]!] = applyMiniBinary((packed >> 10) & 31, d, inner);
              break;
            }
            case MINI_OP_ACCUM_NESTED_LEFT_CONST: {
              const d = slots[A[pc]!]!;
              const a = slots[B[pc]!]!;
              const packed = E[pc]!;
              const inner = applyMiniBinary(packed & 31, pcConst[pc]!, a);
              const mid = applyMiniBinary(
                (packed >> 5) & 31,
                inner,
                pcConst2[pc]!,
              );
              slots[A[pc]!] = applyMiniBinary((packed >> 10) & 31, d, mid);
              break;
            }
            default: {
              const op = ops[pc]!;
              if (op >= MINI_OP_JUMP) {
                const res = execProgramModernFlat(
                  op,
                  pc,
                  A,
                  B,
                  C,
                  D,
                  E,
                  pcConst,
                  pcConst2,
                  slots,
                  st,
                  sp,
                  frame,
                  pcKeyPrivate,
                );
                if (res >= 0) {
                  sp = res;
                } else {
                  const encoded = -res - 1;
                  const target = encoded & 127;
                  if (target === MINI_BREAK_PC) return;
                  sp = encoded >> 7;
                  pc = target - 1;
                }
              } else {
                sp = execProgramExtraFlat(
                  op,
                  pc,
                  A,
                  B,
                  C,
                  D,
                  E,
                  pcConst,
                  pcConst2,
                  slots,
                  st,
                  sp,
                  frame,
                  pcKeyPrivate,
                );
              }
              break;
            }
          }
        }
        if (step !== 0) {
          const cur = slots[indexSlot]!;
          if (typeof cur === "number") {
            slots[indexSlot] = cur + step;
          } else {
            const num = toNumeric(cur);
            slots[indexSlot] =
              typeof num === "bigint"
                ? num + (step === 1 ? 1n : -1n)
                : num + step;
          }
        }
        const idxNow = slots[indexSlot]!;
        let boundNow: Value;
        if (boundKind === 0) boundNow = slots[boundSlot]!;
        else if (boundKind === 1) boundNow = boundConst;
        else if (boundKind === 2) {
          boundNow = readProp(frame, slots[boundBase]!, boundKey, boundPrivate);
        } else {
          boundNow = readBoundChain(frame, slots[boundBase]!);
        }
        let ok: boolean;
        switch (compare) {
          case LOOP_CMP_LT:
            ok = (idxNow as any) < (boundNow as any);
            break;
          case LOOP_CMP_LE:
            ok = (idxNow as any) <= (boundNow as any);
            break;
          case LOOP_CMP_GT:
            ok = (idxNow as any) > (boundNow as any);
            break;
          case LOOP_CMP_GE:
            ok = (idxNow as any) >= (boundNow as any);
            break;
          case LOOP_CMP_SEQ:
            ok = idxNow === boundNow;
            break;
          case LOOP_CMP_SNE:
            ok = idxNow !== boundNow;
            break;
          case LOOP_CMP_EQ:
            ok = (idxNow as any) == (boundNow as any);
            break;
          default:
            ok = (idxNow as any) != (boundNow as any);
            break;
        }
        if (!ok) break;
      }
    };

    const runCell = (
      frame: VMFrame,
      env: readonly Value[],
      isCellEnv: boolean,
    ): void => {
      void isCellEnv;
      const cells = env as unknown as EnvironmentRecord;
      const strict = frame.strict;
      const st: Value[] = new Array<Value>(program.maxStack);
      const boundValue = (): Value => {
        if (boundKind === 0) {
          const c = cells[boundSlot]!;
          if (!c.initialized) throwTdzError();
          return c.value;
        }
        if (boundKind === 1) return boundConst;
        const baseCell = cells[boundBase]!;
        if (!baseCell.initialized) throwTdzError();
        if (boundKind === 3) return readBoundChain(frame, baseCell.value);
        return readProp(frame, baseCell.value, boundKey, boundPrivate);
      };
      const indexValue = (): Value => {
        const c = cells[indexSlot]!;
        if (!c.initialized) throwTdzError();
        return c.value;
      };
      if (precheck && !compareLoopValues(compare, indexValue(), boundValue())) {
        return;
      }
      for (;;) {
        let sp = 0;
        for (let pc = 0; pc < opCount; pc++) {
          switch (ops[pc]!) {
            case MINI_OP_LOAD: {
              const c = cells[A[pc]!]!;
              if (!c.initialized) throwTdzError();
              st[sp++] = c.value;
              break;
            }
            case MINI_OP_LOAD2: {
              const c1 = cells[A[pc]!]!;
              const c2 = cells[B[pc]!]!;
              if (!c1.initialized || !c2.initialized) throwTdzError();
              st[sp++] = c1.value;
              st[sp++] = c2.value;
              break;
            }
            case MINI_OP_PUSH:
              st[sp++] = pcConst[pc]!;
              break;
            case MINI_OP_STORE: {
              const value = st[--sp]!;
              const c = cells[A[pc]!]!;
              if (c.constant === true) throwConstAssignError();
              if (c.fnNameBinding === true) {
                if (strict) throwConstAssignError();
              } else {
                if (c.tdz === true && !c.initialized) throwTdzError();
                c.value = value;
                c.initialized = true;
              }
              break;
            }
            case MINI_OP_BINARY: {
              const r = st[--sp]!;
              const l = st[--sp]!;
              st[sp++] = applyMiniBinary(A[pc]!, l, r);
              break;
            }
            case MINI_OP_BINARY_CONST: {
              const l = st[--sp]!;
              st[sp++] = applyMiniBinary(A[pc]!, l, pcConst[pc]!);
              break;
            }
            case MINI_OP_UNARY:
              st[sp - 1] = applyMiniUnary(A[pc]!, st[sp - 1]!);
              break;
            case MINI_OP_ACCUM_LOCAL: {
              const ca = cells[A[pc]!]!;
              const cb = cells[B[pc]!]!;
              if (!ca.initialized || !cb.initialized) throwTdzError();
              const next = applyMiniBinary(C[pc]!, ca.value, cb.value);
              writeAccumCell(frame, ca, next);
              break;
            }
            case MINI_OP_ACCUM_CONST: {
              const c = cells[A[pc]!]!;
              if (!c.initialized) throwTdzError();
              const next = applyMiniBinary(B[pc]!, c.value, pcConst[pc]!);
              writeAccumCell(frame, c, next);
              break;
            }
            case MINI_OP_ACCUM_MUL_CONST: {
              const ct = cells[A[pc]!]!;
              const cf = cells[B[pc]!]!;
              if (!ct.initialized || !cf.initialized) throwTdzError();
              const next =
                (ct.value as any) + (cf.value as any) * (pcConst[pc] as any);
              writeAccumCell(frame, ct, next);
              break;
            }
            case MINI_OP_INC: {
              const c = cells[A[pc]!]!;
              if (!c.initialized) throwTdzError();
              const num = toNumeric(c.value);
              if (c.constant === true) throwConstAssignError();
              if (c.fnNameBinding === true) {
                if (strict) throwConstAssignError();
              } else if (c.tdz === true && !c.initialized) {
                throwTdzError();
              } else {
                const delta = B[pc]!;
                c.value =
                  typeof num === "bigint"
                    ? num + (delta === 1 ? 1n : -1n)
                    : num + delta;
                c.initialized = true;
              }
              break;
            }
            case MINI_OP_RESOLVE_SPREAD: {
              const count = A[pc]!;
              if (!hasDefaultArrayIterator()) {
                const start = sp - count;
                const values = st.slice(start, sp);
                const spread = [...values];
                for (let k = 0; k < count; k++) st[start + k] = spread[k]!;
              }
              break;
            }
            case MINI_OP_SWITCH_ACCUM: {
              const table = tables![C[pc]!]!;
              const discriminant = st[--sp]!;
              let delta: Value;
              let matched = false;
              if (
                typeof discriminant === "number" &&
                discriminant >= table.min
              ) {
                const idx = discriminant - table.min;
                if (idx < table.values.length && idx === (idx | 0)) {
                  delta = table.values[idx] as Value;
                  matched = true;
                }
              }
              if (!matched) delta = table.defaultValue as Value;
              const c = cells[A[pc]!]!;
              if (!c.initialized) throwTdzError();
              const next = applyMiniBinary(B[pc]!, c.value, delta);
              writeAccumCell(frame, c, next);
              break;
            }
            case MINI_OP_ACCUM_NESTED: {
              const cd = cells[A[pc]!]!;
              const ca = cells[B[pc]!]!;
              const cb = cells[C[pc]!]!;
              if (!cd.initialized || !ca.initialized || !cb.initialized) {
                throwTdzError();
              }
              const d = cd.value;
              const a = ca.value;
              const b = cb.value;
              const inner = applyMiniBinary(D[pc]!, a, b);
              const next = applyMiniBinary(E[pc]!, d, inner);
              storeCellValue(frame, cd, next);
              break;
            }
            case MINI_OP_ACCUM_NESTED_CONST: {
              const cd = cells[A[pc]!]!;
              const ca = cells[B[pc]!]!;
              if (!cd.initialized || !ca.initialized) throwTdzError();
              const d = cd.value;
              const a = ca.value;
              const inner = applyMiniBinary(D[pc]!, a, pcConst[pc]!);
              const next = applyMiniBinary(E[pc]!, d, inner);
              storeCellValue(frame, cd, next);
              break;
            }
            case MINI_OP_ACCUM_NESTED3: {
              const cd = cells[A[pc]!]!;
              const ca = cells[B[pc]!]!;
              const cb = cells[C[pc]!]!;
              if (!cd.initialized || !ca.initialized || !cb.initialized) {
                throwTdzError();
              }
              const d = cd.value;
              const a = ca.value;
              const b = cb.value;
              const packed = E[pc]!;
              const inner = applyMiniBinary(packed & 31, a, b);
              const cc = cells[D[pc]!]!;
              if (!cc.initialized) throwTdzError();
              const cVal = cc.value;
              const mid = applyMiniBinary((packed >> 5) & 31, inner, cVal);
              const next = applyMiniBinary((packed >> 10) & 31, d, mid);
              storeCellValue(frame, cd, next);
              break;
            }
            case MINI_OP_BINARY_LEFT_CONST_LOCAL: {
              const srcCell = cells[B[pc]!]!;
              if (!srcCell.initialized) throwTdzError();
              const next = applyMiniBinary(D[pc]!, pcConst[pc]!, srcCell.value);
              storeCellValue(frame, cells[A[pc]!]!, next);
              break;
            }
            case MINI_OP_ACCUM_NESTED_DEEP: {
              const ca = cells[B[pc]!]!;
              const cb = cells[C[pc]!]!;
              if (!ca.initialized || !cb.initialized) throwTdzError();
              const a = ca.value;
              const b = cb.value;
              const packed = E[pc]!;
              const inner2 = applyMiniBinary(
                (packed >> 5) & 31,
                b,
                pcConst[pc]!,
              );
              const cd = cells[A[pc]!]!;
              if (!cd.initialized) throwTdzError();
              const inner = applyMiniBinary(packed & 31, a, inner2);
              const next = applyMiniBinary(
                (packed >> 10) & 31,
                cd.value,
                inner,
              );
              storeCellValue(frame, cd, next);
              break;
            }
            case MINI_OP_ACCUM_NESTED_LEFT_CONST: {
              const cd = cells[A[pc]!]!;
              if (!cd.initialized) throwTdzError();
              const ca = cells[B[pc]!]!;
              if (!ca.initialized) throwTdzError();
              const d = cd.value;
              const a = ca.value;
              const packed = E[pc]!;
              const inner = applyMiniBinary(packed & 31, pcConst[pc]!, a);
              const mid = applyMiniBinary(
                (packed >> 5) & 31,
                inner,
                pcConst2[pc]!,
              );
              const next = applyMiniBinary((packed >> 10) & 31, d, mid);
              storeCellValue(frame, cd, next);
              break;
            }
            default: {
              const op = ops[pc]!;
              if (op >= MINI_OP_JUMP) {
                const res = execProgramModernCell(
                  op,
                  pc,
                  frame,
                  A,
                  B,
                  C,
                  D,
                  E,
                  pcConst,
                  pcConst2,
                  cells,
                  st,
                  sp,
                  pcKeyPrivate,
                );
                if (res >= 0) {
                  sp = res;
                } else {
                  const encoded = -res - 1;
                  const target = encoded & 127;
                  if (target === MINI_BREAK_PC) return;
                  sp = encoded >> 7;
                  pc = target - 1;
                }
              } else {
                sp = execProgramExtraCell(
                  op,
                  pc,
                  frame,
                  A,
                  B,
                  C,
                  D,
                  E,
                  pcConst,
                  pcConst2,
                  cells,
                  st,
                  sp,
                  pcKeyPrivate,
                );
              }
              break;
            }
          }
        }
        if (step !== 0) {
          const c = cells[indexSlot]!;
          if (!c.initialized) throwTdzError();
          const num = toNumeric(c.value);
          if (c.constant === true) throwConstAssignError();
          if (c.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
          } else {
            if (c.tdz === true && !c.initialized) throwTdzError();
            c.value =
              typeof num === "bigint"
                ? num + (step === 1 ? 1n : -1n)
                : num + step;
            c.initialized = true;
          }
        }
        if (!compareLoopValues(compare, indexValue(), boundValue())) {
          break;
        }
      }
    };

    return (frame, env, isCellEnv) => {
      if (isCellEnv) runCell(frame, env, isCellEnv);
      else runFlat(frame, env, isCellEnv);
    };
  }

  if (
    kind === LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE ||
    kind === LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE
  ) {
    const program = plan.program!;
    const bindings = plan.pattern;
    const fastLoop = kind === LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE;
    const { pcConst, pcConst2, pcKeyPrivate } =
      prepareProgramConstants(program);
    return (frame, env, isCellEnv) => {
      if (!isCellEnv) {
        const slots = env as unknown as Value[];
        const writeBinding = (slot: number, value: Value): void => {
          slots[slot] = value;
        };
        if (fastLoop) {
          const arrSlot = plan.arr;
          const indexSlot = plan.index;
          for (;;) {
            const arr = slots[arrSlot] as Value[];
            const i = slots[indexSlot] as number;
            if (!(i < (arr as any).length)) {
              stPush(frame, undefined);
              return;
            }
            slots[indexSlot] = i + 1;
            const value = (arr as any)[i] as Value;
            destructureArrayPattern(value, bindings, frame, writeBinding);
            runForOfBodyFlat(
              program,
              pcConst,
              pcConst2,
              pcKeyPrivate,
              frame,
              slots,
            );
          }
        }
        const iteratorSlot = plan.base;
        const nextSlot = plan.first;
        const iterator = slots[iteratorSlot]!;
        const next = slots[nextSlot]!;
        for (;;) {
          const result = Reflect.apply(next as any, iterator, EMPTY_ARGS);
          if (
            result === null ||
            (typeof result !== "object" && typeof result !== "function")
          ) {
            throw new TypeError("Iterator result is not an object");
          }
          const record = result as Record<string, Value>;
          if (record.done) {
            stPush(frame, undefined);
            return;
          }
          const value = record.value;
          try {
            destructureArrayPattern(value, bindings, frame, writeBinding);
            runForOfBodyFlat(
              program,
              pcConst,
              pcConst2,
              pcKeyPrivate,
              frame,
              slots,
            );
          } catch (err) {
            closeIteratorForThrow(iterator);
            throw err;
          }
        }
      }
      const cells = env as EnvironmentRecord;
      const writeBindingCell = (slot: number, value: Value): void => {
        const cell = cells[slot]!;
        cell.value = value;
        cell.initialized = true;
      };
      if (fastLoop) {
        const arrSlot = plan.arr;
        const indexSlot = plan.index;
        for (;;) {
          const arr = cells[arrSlot]!.value as Value[];
          const indexCell = cells[indexSlot]!;
          const i = indexCell.value as number;
          if (!(i < (arr as any).length)) {
            stPush(frame, undefined);
            return;
          }
          indexCell.value = i + 1;
          const value = (arr as any)[i] as Value;
          destructureArrayPattern(value, bindings, frame, writeBindingCell);
          runForOfBodyCell(
            program,
            pcConst,
            pcConst2,
            pcKeyPrivate,
            frame,
            cells,
          );
        }
      }
      const iteratorSlot = plan.base;
      const nextSlot = plan.first;
      for (;;) {
        const iterator = cells[iteratorSlot]!.value;
        const next = cells[nextSlot]!.value;
        const result = Reflect.apply(next as any, iterator, EMPTY_ARGS);
        if (
          result === null ||
          (typeof result !== "object" && typeof result !== "function")
        ) {
          throw new TypeError("Iterator result is not an object");
        }
        const record = result as Record<string, Value>;
        if (record.done) {
          stPush(frame, undefined);
          return;
        }
        const value = record.value;
        try {
          destructureArrayPattern(value, bindings, frame, writeBindingCell);
          runForOfBodyCell(
            program,
            pcConst,
            pcConst2,
            pcKeyPrivate,
            frame,
            cells,
          );
        } catch (err) {
          closeIteratorForThrow(iterator);
          throw err;
        }
      }
    };
  }

  if (kind === LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE) {
    const program = plan.program!;
    const bindings = plan.pattern;
    const { pcConst, pcConst2, pcKeyPrivate } =
      prepareProgramConstants(program);
    return (frame, env, isCellEnv) => {
      if (!isCellEnv) {
        const slots = env as unknown as Value[];
        const writeBinding = (slot: number, value: Value): void => {
          slots[slot] = value;
        };
        const iterator = slots[plan.base] as unknown as {
          arr: Value[];
          idx: number;
        };
        for (;;) {
          const idx = iterator.idx++;
          const arr = iterator.arr;
          if (!(idx < arr.length)) {
            stPush(frame, undefined);
            return;
          }
          const value = arr[idx]!;
          try {
            destructureArrayPattern(value, bindings, frame, writeBinding);
            runForOfBodyFlat(
              program,
              pcConst,
              pcConst2,
              pcKeyPrivate,
              frame,
              slots,
            );
          } catch (err) {
            closeIteratorForThrow(iterator);
            throw err;
          }
        }
      }
      const cells = env as EnvironmentRecord;
      const writeBindingCell = (slot: number, value: Value): void => {
        const cell = cells[slot]!;
        cell.value = value;
        cell.initialized = true;
      };
      const iterator = cells[plan.base]!.value as unknown as {
        arr: Value[];
        idx: number;
      };
      for (;;) {
        const idx = iterator.idx++;
        const arr = iterator.arr;
        if (!(idx < arr.length)) {
          stPush(frame, undefined);
          return;
        }
        const value = arr[idx]!;
        try {
          destructureArrayPattern(value, bindings, frame, writeBindingCell);
          runForOfBodyCell(
            program,
            pcConst,
            pcConst2,
            pcKeyPrivate,
            frame,
            cells,
          );
        } catch (err) {
          closeIteratorForThrow(iterator);
          throw err;
        }
      }
    };
  }

  if (
    kind === LOOP_PLAN_ARRAY_FOR_OF_PROGRAM ||
    kind === LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM ||
    kind === LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM
  ) {
    const program = plan.program!;
    const arrSlot = plan.arr;
    const indexSlot = plan.index;
    const iteratorSlot = plan.base;
    const nextSlot = plan.first;
    const bindingSlot = plan.binding;
    const { pcConst, pcConst2, pcKeyPrivate } =
      prepareProgramConstants(program);
    return (frame, env, isCellEnv) => {
      if (!isCellEnv) {
        const slots = env as unknown as Value[];
        if (kind === LOOP_PLAN_ARRAY_FOR_OF_PROGRAM) {
          for (;;) {
            const arr = slots[arrSlot] as Value[];
            const i = slots[indexSlot] as number;
            if (!(i < (arr as any).length)) {
              stPush(frame, undefined);
              return;
            }
            slots[indexSlot] = i + 1;
            slots[bindingSlot] = (arr as any)[i] as Value;
            runForOfBodyFlat(
              program,
              pcConst,
              pcConst2,
              pcKeyPrivate,
              frame,
              slots,
            );
          }
        }
        if (kind === LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM) {
          const iterator = slots[iteratorSlot]!;
          const next = slots[nextSlot]!;
          for (;;) {
            const result = Reflect.apply(next as any, iterator, EMPTY_ARGS);
            if (
              result === null ||
              (typeof result !== "object" && typeof result !== "function")
            ) {
              throw new TypeError("Iterator result is not an object");
            }
            const record = result as Record<string, Value>;
            if (record.done) {
              stPush(frame, undefined);
              return;
            }
            const value = record.value;
            slots[bindingSlot] = value;
            try {
              runForOfBodyFlat(
                program,
                pcConst,
                pcConst2,
                pcKeyPrivate,
                frame,
                slots,
              );
            } catch (err) {
              closeIteratorForThrow(iterator);
              throw err;
            }
          }
        }
        const iterator = slots[iteratorSlot] as unknown as {
          arr: Value[];
          idx: number;
        };
        for (;;) {
          const idx = iterator.idx++;
          const arr = iterator.arr;
          if (!(idx < arr.length)) {
            stPush(frame, undefined);
            return;
          }
          slots[bindingSlot] = arr[idx]!;
          try {
            runForOfBodyFlat(
              program,
              pcConst,
              pcConst2,
              pcKeyPrivate,
              frame,
              slots,
            );
          } catch (err) {
            closeIteratorForThrow(iterator);
            throw err;
          }
        }
      }
      const cells = env as unknown as EnvironmentRecord;
      if (kind === LOOP_PLAN_ARRAY_FOR_OF_PROGRAM) {
        for (;;) {
          const arr = cells[arrSlot]!.value as Value[];
          const indexCell = cells[indexSlot]!;
          const i = indexCell.value as number;
          if (!(i < (arr as any).length)) {
            stPush(frame, undefined);
            return;
          }
          indexCell.value = i + 1;
          const bindingCell = cells[bindingSlot]!;
          bindingCell.value = (arr as any)[i] as Value;
          bindingCell.initialized = true;
          runForOfBodyCell(
            program,
            pcConst,
            pcConst2,
            pcKeyPrivate,
            frame,
            cells,
          );
        }
      }
      if (kind === LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM) {
        for (;;) {
          const iterator = cells[iteratorSlot]!.value;
          const next = cells[nextSlot]!.value;
          const result = Reflect.apply(next as any, iterator, EMPTY_ARGS);
          if (
            result === null ||
            (typeof result !== "object" && typeof result !== "function")
          ) {
            throw new TypeError("Iterator result is not an object");
          }
          const record = result as Record<string, Value>;
          if (record.done) {
            stPush(frame, undefined);
            return;
          }
          const value = record.value;
          try {
            const bindingCell = cells[bindingSlot]!;
            bindingCell.value = value;
            bindingCell.initialized = true;
            runForOfBodyCell(
              program,
              pcConst,
              pcConst2,
              pcKeyPrivate,
              frame,
              cells,
            );
          } catch (err) {
            closeIteratorForThrow(iterator);
            throw err;
          }
        }
      }
      const iterator = cells[iteratorSlot]!.value as unknown as {
        arr: Value[];
        idx: number;
      };
      for (;;) {
        const idx = iterator.idx++;
        const arr = iterator.arr;
        if (!(idx < arr.length)) {
          stPush(frame, undefined);
          return;
        }
        try {
          const bindingCell = cells[bindingSlot]!;
          bindingCell.value = arr[idx]!;
          bindingCell.initialized = true;
          runForOfBodyCell(
            program,
            pcConst,
            pcConst2,
            pcKeyPrivate,
            frame,
            cells,
          );
        } catch (err) {
          closeIteratorForThrow(iterator);
          throw err;
        }
      }
    };
  }

  if (kind === LOOP_PLAN_FOR_IN) {
    const program = plan.program!;
    const { pcConst, pcConst2, pcKeyPrivate } =
      prepareProgramConstants(program);
    return (frame, env, isCellEnv) => {
      if (!isCellEnv) {
        const slots = env as unknown as Value[];
        const objSlot = plan.arr;
        const keysSlot = plan.first;
        const indexSlot = plan.index;
        const keySlot = plan.binding;
        for (;;) {
          const keys = slots[keysSlot] as Value[];
          let i = slots[indexSlot] as number;
          const len = keys.length;
          const objValue = slots[objSlot];
          const targetObj =
            objValue === null || objValue === undefined
              ? undefined
              : Object(objValue);
          let hit = false;
          while (i < len) {
            const k = keys[i++]!;
            if (k in (targetObj as object)) {
              slots[indexSlot] = i;
              slots[keySlot] = k;
              hit = true;
              break;
            }
          }
          if (!hit) {
            if (i >= len) slots[indexSlot] = i;
            return;
          }
          runForOfBodyFlat(
            program,
            pcConst,
            pcConst2,
            pcKeyPrivate,
            frame,
            slots,
          );
        }
      }
      const cells = env as EnvironmentRecord;
      const objSlot = plan.arr;
      const keysSlot = plan.first;
      const indexSlot = plan.index;
      const keySlot = plan.binding;
      for (;;) {
        const objCell = cells[objSlot]!;
        if (!objCell.initialized) throwTdzError();
        const keysCell = cells[keysSlot]!;
        if (!keysCell.initialized) throwTdzError();
        const indexCell = cells[indexSlot]!;
        if (!indexCell.initialized) throwTdzError();
        const keys = keysCell.value as Value[];
        let i = indexCell.value as number;
        const len = keys.length;
        const objValue = objCell.value;
        const targetObj =
          objValue === null || objValue === undefined
            ? undefined
            : Object(objValue);
        let hit = false;
        while (i < len) {
          const k = keys[i++]!;
          if (k in (targetObj as object)) {
            indexCell.value = i;
            indexCell.initialized = true;
            const keyCell = cells[keySlot]!;
            keyCell.value = k;
            keyCell.initialized = true;
            hit = true;
            break;
          }
        }
        if (!hit) {
          if (i >= len) {
            indexCell.value = i;
            indexCell.initialized = true;
          }
          return;
        }
        runForOfBodyCell(
          program,
          pcConst,
          pcConst2,
          pcKeyPrivate,
          frame,
          cells,
        );
      }
    };
  }

  if (kind === LOOP_PLAN_ITERATOR_FOR_OF) {
    return (frame, env, isCellEnv) => {
      if (!isCellEnv) {
        const slots = env as unknown as Value[];
        const iterator = slots[baseSlot]!;
        const next = slots[firstSlot]!;
        for (;;) {
          const result = Reflect.apply(
            next as (...args: unknown[]) => unknown,
            iterator,
            EMPTY_ARGS,
          );
          if (
            result === null ||
            (typeof result !== "object" && typeof result !== "function")
          ) {
            throw new TypeError("Iterator result is not an object");
          }
          const record = result as Record<string, Value>;
          if (record.done) {
            stPush(frame, undefined);
            return;
          }
          const value = record.value;
          slots[bindingSlot] = value;
          try {
            slots[targetSlot] = (slots[targetSlot] as any) + (value as any);
          } catch (err) {
            closeIteratorForThrow(iterator);
            throw err;
          }
        }
      }
      const cells = env as EnvironmentRecord;
      for (;;) {
        const iterator = cells[baseSlot]!.value;
        const next = cells[firstSlot]!.value;
        const result = Reflect.apply(
          next as (...args: unknown[]) => unknown,
          iterator,
          EMPTY_ARGS,
        );
        if (
          result === null ||
          (typeof result !== "object" && typeof result !== "function")
        ) {
          throw new TypeError("Iterator result is not an object");
        }
        const record = result as Record<string, Value>;
        if (record.done) {
          stPush(frame, undefined);
          return;
        }
        const value = record.value;
        try {
          const bindingCell = cells[bindingSlot]!;
          bindingCell.value = value;
          bindingCell.initialized = true;
          const targetCell = cells[targetSlot]!;
          if (!targetCell.initialized || !bindingCell.initialized) {
            throwTdzError();
          }
          const nextValue =
            (targetCell.value as any) + (bindingCell.value as any);
          if (targetCell.constant === true) throwConstAssignError();
          if (targetCell.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
          } else {
            if (targetCell.tdz === true && !targetCell.initialized) {
              throwTdzError();
            }
            targetCell.value = nextValue;
            targetCell.initialized = true;
          }
        } catch (err) {
          closeIteratorForThrow(iterator);
          throw err;
        }
      }
    };
  }

  if (kind === LOOP_PLAN_ARRAY_FOR_OF) {
    return (frame, env, isCellEnv) => {
      if (!isCellEnv) {
        const slots = env as unknown as Value[];
        for (;;) {
          const arr = slots[arrSlot] as Value[];
          const i = slots[indexSlot] as number;
          if (!(i < (arr as any).length)) {
            stPush(frame, undefined);
            return;
          }
          slots[indexSlot] = i + 1;
          const value = (arr as any)[i] as Value;
          slots[bindingSlot] = value;
          slots[targetSlot] = (slots[targetSlot] as any) + (value as any);
        }
      }
      const cells = env as EnvironmentRecord;
      for (;;) {
        const arr = cells[arrSlot]!.value as Value[];
        const indexCell = cells[indexSlot]!;
        const i = indexCell.value as number;
        if (i < (arr as any).length) {
          indexCell.value = i + 1;
          const bindingCell = cells[bindingSlot]!;
          bindingCell.value = (arr as any)[i] as Value;
          bindingCell.initialized = true;
          const targetCell = cells[targetSlot]!;
          if (!targetCell.initialized || !bindingCell.initialized) {
            throwTdzError();
          }
          const next = (targetCell.value as any) + (bindingCell.value as any);
          if (targetCell.constant === true) throwConstAssignError();
          if (targetCell.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
          } else {
            if (targetCell.tdz === true && !targetCell.initialized) {
              throwTdzError();
            }
            targetCell.value = next;
            targetCell.initialized = true;
          }
        } else {
          stPush(frame, undefined);
          return;
        }
      }
    };
  }

  if (kind === LOOP_PLAN_ACCUM_INDEX) {
    return (frame, env, isCellEnv) => {
      if (!isCellEnv) {
        const slots = env as unknown as Value[];
        let i = slots[indexSlot] as any;
        const readBound = (): Value =>
          readProp(frame, slots[baseSlot] as Value, key, isPrivate);
        if (precheck && !(i < (readBound() as any))) return;
        for (;;) {
          const base = slots[baseSlot] as Value;
          let t = slots[targetSlot] as Value;
          t = (t as any) + (readIndexValue(frame, base, i) as any);
          slots[targetSlot] = t;
          const numeric = toNumeric(i);
          i = typeof numeric === "bigint" ? numeric + 1n : numeric + 1;
          slots[indexSlot] = i;
          if (!(i < (readBound() as any))) break;
        }
        return;
      }
      const cells = env as EnvironmentRecord;
      if (precheck) {
        const left = cells[indexSlot]!;
        const baseCell = cells[baseSlot]!;
        if (!left.initialized || !baseCell.initialized) throwTdzError();
        const prop = readProp(frame, baseCell.value, key, isPrivate);
        if (!((left.value as any) < (prop as any))) return;
      }
      for (;;) {
        const targetCell = cells[targetSlot]!;
        const baseCell = cells[baseSlot]!;
        const oldIndexCell = cells[indexSlot]!;
        if (
          !targetCell.initialized ||
          !baseCell.initialized ||
          !oldIndexCell.initialized
        ) {
          throwTdzError();
        }
        const next =
          (targetCell.value as any) +
          (readIndexValue(frame, baseCell.value, oldIndexCell.value) as any);
        if (targetCell.constant === true) throwConstAssignError();
        if (targetCell.fnNameBinding === true) {
          if (frame.strict) throwConstAssignError();
        } else {
          targetCell.value = next;
        }
        const indexCell = cells[indexSlot]!;
        if (!indexCell.initialized) throwTdzError();
        const numeric = toNumeric(indexCell.value);
        if (indexCell.constant === true) throwConstAssignError();
        if (indexCell.fnNameBinding === true) {
          if (frame.strict) throwConstAssignError();
        } else {
          indexCell.value =
            typeof numeric === "bigint" ? numeric + 1n : numeric + 1;
        }
        const left = cells[indexSlot]!;
        const boundCell = cells[baseSlot]!;
        if (!left.initialized || !boundCell.initialized) throwTdzError();
        const prop = readProp(frame, boundCell.value, key, isPrivate);
        if (!((left.value as any) < (prop as any))) break;
      }
    };
  }

  // 其余种类：累加目标 + 索引自增 + `<` 比较。
  return (frame, env, isCellEnv) => {
    if (!isCellEnv) {
      const slots = env as unknown as Value[];
      const readFirst = (t: Value, i: Value): Value =>
        firstSlot === indexSlot
          ? i
          : firstSlot === targetSlot
            ? t
            : (slots[firstSlot] as Value);
      // 纯数值快路径：全部操作数都是 number 时运算不会抛错、也不会调用
      // 用户代码，槽位写回可以推迟到循环结束（结果与逐轮写入一致）。
      const firstStable = firstSlot !== indexSlot && firstSlot !== targetSlot;
      const usesFirst =
        kind === LOOP_PLAN_ACCUM_LOCAL ||
        kind === LOOP_PLAN_ACCUM_LOCAL_CONST ||
        kind === LOOP_PLAN_ACCUM_LOCAL_ARITH;
      const firstOk =
        !usesFirst || !firstStable || typeof slots[firstSlot] === "number";
      const boundOk =
        kind === LOOP_PLAN_ACCUM_LOCAL_CONST
          ? typeof constant === "number"
          : typeof slots[boundSlot] === "number";
      const constantOk =
        (kind !== LOOP_PLAN_ACCUM_CONST || typeof constant !== "bigint") &&
        (kind !== LOOP_PLAN_ACCUM_LOCAL_MUL_CONST ||
          typeof constant === "number");
      const numeric =
        typeof slots[targetSlot] === "number" &&
        typeof slots[indexSlot] === "number" &&
        firstOk &&
        boundOk &&
        constantOk;
      if (numeric) {
        let t = slots[targetSlot] as number;
        let i = slots[indexSlot] as number;
        const bound =
          kind === LOOP_PLAN_ACCUM_LOCAL_CONST
            ? (constant as number)
            : (slots[boundSlot] as number);
        if (precheck && !(i < bound)) return;
        const firstValue = firstStable ? (slots[firstSlot] as number) : 0;
        if (kind === LOOP_PLAN_ACCUM_LOCAL_MUL_CONST) {
          const c = constant as number;
          do {
            t = t + i * c;
            i = i + 1;
          } while (i < bound);
        } else if (kind === LOOP_PLAN_ACCUM_LOCAL && operator === LOOP_OP_MUL) {
          if (firstSlot === indexSlot) {
            do {
              t = t + i * i;
              i = i + 1;
            } while (i < bound);
          } else if (firstSlot === targetSlot) {
            do {
              t = t + t * i;
              i = i + 1;
            } while (i < bound);
          } else {
            const f = firstValue;
            do {
              t = t + f * i;
              i = i + 1;
            } while (i < bound);
          }
        } else if (
          kind === LOOP_PLAN_ACCUM_LOCAL ||
          kind === LOOP_PLAN_ACCUM_LOCAL_CONST
        ) {
          if (firstSlot === indexSlot) {
            do {
              t = t + i;
              i = i + 1;
            } while (i < bound);
          } else if (firstSlot === targetSlot) {
            do {
              t = t + t;
              i = i + 1;
            } while (i < bound);
          } else {
            const f = firstValue;
            do {
              t = t + f;
              i = i + 1;
            } while (i < bound);
          }
        } else if (kind === LOOP_PLAN_ACCUM_LOCAL_ARITH) {
          do {
            const f =
              firstSlot === indexSlot
                ? i
                : firstSlot === targetSlot
                  ? t
                  : firstValue;
            t = applyArith(operator, t, f) as number;
            i = i + 1;
          } while (i < bound);
        } else {
          const c = constant as Value;
          do {
            t = applyArith(operator, t, c) as number;
            i = i + 1;
          } while (i < bound);
        }
        slots[targetSlot] = t;
        slots[indexSlot] = i;
        return;
      }
      // 字符串常量累加特化：`s += "x"` 且 s 是字符串、索引/上界为安全整数时，
      // 等价于 `s + "x".repeat(count)`；长度超阈值时回退通用路径，保持逐轮
      // 写入与抛错时机完全一致。
      if (
        kind === LOOP_PLAN_ACCUM_CONST &&
        operator === LOOP_OP_ADD &&
        typeof constant === "string"
      ) {
        const target = slots[targetSlot] as Value;
        const idx = slots[indexSlot] as Value;
        const bound = slots[boundSlot] as Value;
        if (
          typeof target === "string" &&
          typeof idx === "number" &&
          typeof bound === "number" &&
          Number.isSafeInteger(idx) &&
          Number.isSafeInteger(bound)
        ) {
          if (precheck && !(idx < bound)) return;
          const count = idx < bound ? bound - idx : 1;
          if (
            count > 0 &&
            (constant.length === 0 ||
              target.length + constant.length * count <= 0x08000000)
          ) {
            slots[targetSlot] = target + constant.repeat(count);
            slots[indexSlot] = idx + count;
            return;
          }
        }
      }
      // 通用平坦帧路径：保留 JS 原生语义与逐轮写回。
      let i = slots[indexSlot] as Value;
      if (precheck) {
        const bound =
          kind === LOOP_PLAN_ACCUM_LOCAL_CONST
            ? constant
            : (slots[boundSlot] as Value);
        if (!((i as any) < (bound as any))) return;
      }
      for (;;) {
        let t = slots[targetSlot] as Value;
        if (kind === LOOP_PLAN_ACCUM_LOCAL_MUL_CONST) {
          t = (t as any) + (i as any) * (constant as any);
        } else if (kind === LOOP_PLAN_ACCUM_LOCAL && operator === LOOP_OP_MUL) {
          t = (t as any) + (readFirst(t, i) as any) * (i as any);
        } else if (kind === LOOP_PLAN_ACCUM_LOCAL_CONST) {
          t = (t as any) + (readFirst(t, i) as any);
        } else if (kind === LOOP_PLAN_ACCUM_LOCAL) {
          t = (t as any) + (readFirst(t, i) as any);
        } else if (kind === LOOP_PLAN_ACCUM_LOCAL_ARITH) {
          t = applyArith(operator, t, readFirst(t, i));
        } else {
          t = applyArith(operator, t, constant);
        }
        slots[targetSlot] = t;
        const numericIndex = toNumeric(i);
        i =
          typeof numericIndex === "bigint"
            ? numericIndex + 1n
            : numericIndex + 1;
        slots[indexSlot] = i;
        const bound =
          kind === LOOP_PLAN_ACCUM_LOCAL_CONST
            ? constant
            : (slots[boundSlot] as Value);
        if (!((i as any) < (bound as any))) break;
      }
      return;
    }

    const cells = env as EnvironmentRecord;
    if (precheck) {
      const left = cells[indexSlot]!;
      if (!left.initialized) throwTdzError();
      let bound: Value;
      if (kind === LOOP_PLAN_ACCUM_LOCAL_CONST) {
        bound = constant;
      } else {
        const boundCell = cells[boundSlot]!;
        if (!boundCell.initialized) throwTdzError();
        bound = boundCell.value;
      }
      if (!((left.value as any) < (bound as any))) return;
    }
    for (;;) {
      if (kind === LOOP_PLAN_ACCUM_LOCAL) {
        const accCell = cells[targetSlot]!;
        const firstCell = cells[firstSlot]!;
        const oldIndexCell = cells[indexSlot]!;
        if (operator === LOOP_OP_MUL) {
          if (
            !accCell.initialized ||
            !firstCell.initialized ||
            !oldIndexCell.initialized
          ) {
            throwTdzError();
          }
        } else if (!accCell.initialized || !firstCell.initialized) {
          throwTdzError();
        }
        const next =
          operator === LOOP_OP_MUL
            ? (accCell.value as any) +
              (firstCell.value as any) * (oldIndexCell.value as any)
            : (accCell.value as any) + (firstCell.value as any);
        writeAccumCell(frame, accCell, next);
      } else if (kind === LOOP_PLAN_ACCUM_LOCAL_CONST) {
        const accCell = cells[targetSlot]!;
        const firstCell = cells[firstSlot]!;
        if (!accCell.initialized || !firstCell.initialized) throwTdzError();
        const next = (accCell.value as any) + (firstCell.value as any);
        writeAccumCell(frame, accCell, next);
      } else if (kind === LOOP_PLAN_ACCUM_CONST) {
        const accCell = cells[targetSlot]!;
        if (!accCell.initialized) throwTdzError();
        const next = applyArith(operator, accCell.value, constant);
        writeAccumCell(frame, accCell, next);
      } else if (kind === LOOP_PLAN_ACCUM_LOCAL_ARITH) {
        const accCell = cells[targetSlot]!;
        const firstCell = cells[firstSlot]!;
        if (!accCell.initialized || !firstCell.initialized) throwTdzError();
        const next = applyArith(operator, accCell.value, firstCell.value);
        writeAccumCell(frame, accCell, next);
      } else {
        const accCell = cells[targetSlot]!;
        const indexCell = cells[indexSlot]!;
        if (!accCell.initialized || !indexCell.initialized) throwTdzError();
        const next =
          (accCell.value as number) +
          (indexCell.value as number) * (constant as number);
        writeAccumCell(frame, accCell, next);
      }
      incrementCell(frame, cells, indexSlot);
      const left = cells[indexSlot]!;
      if (!left.initialized) throwTdzError();
      let bound: Value;
      if (kind === LOOP_PLAN_ACCUM_LOCAL_CONST) {
        bound = constant;
      } else {
        const boundCell = cells[boundSlot]!;
        if (!boundCell.initialized) throwTdzError();
        bound = boundCell.value;
      }
      if (!((left.value as any) < (bound as any))) break;
    }
  };
}
