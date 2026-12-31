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
  type DecodedLoopPlan,
} from "../../bytecode/loop-plan.js";
import type { Cell, EnvironmentRecord } from "../frame.js";
import { throwConstAssignError, throwTdzError } from "./errors.js";
import {
  isPrivateKeyString,
  readIndexValue,
  stPush,
  toNumeric,
} from "./helpers.js";
import type { Value, VMFrame } from "./types.js";

export type LoopPlanRunner = (
  frame: VMFrame,
  env: EnvironmentRecord | readonly Value[],
  isCellEnv: boolean,
) => void;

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
