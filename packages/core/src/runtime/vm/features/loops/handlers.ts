/**
 * 循环与解构超级指令处理器。
 *
 * 这些指令只由循环 / 解构优化发射；移出核心解释器主循环可避免 `step`
 * 函数体随优化指令持续膨胀，影响 V8 对所有字节码的优化收益。
 */

import { throwConstAssignError, throwTdzError } from "../../errors.js";
import { EnvironmentRecord } from "../../../frame.js";
import { isFastIterator, stPush, toNumeric } from "../../helpers.js";
import { readIndexValue } from "../../interpreter.js";
import type { OpcodeContext, OpcodeHandler, Value } from "../../types.js";

function forInStep(ctx: OpcodeContext, op: number): void {
  const { frame, reader: r, module } = ctx;
  // FOR_IN_STEP(_SHORT)：循环头一步完成测试 / 取键 / in 检查 / 索引自增。
  // 操作数：[obj][keys][index][key][rel i8 / target]。
  let oIdx: number, kIdx: number, iIdx: number, keyIdx: number;
  if (r.operandWidth === 2) {
    const p = r.pos;
    r.pos = p + 8;
    oIdx = r.bytes[p]! | (r.bytes[p + 1]! << 8);
    kIdx = r.bytes[p + 2]! | (r.bytes[p + 3]! << 8);
    iIdx = r.bytes[p + 4]! | (r.bytes[p + 5]! << 8);
    keyIdx = r.bytes[p + 6]! | (r.bytes[p + 7]! << 8);
  } else {
    oIdx = r.readOperand();
    kIdx = r.readOperand();
    iIdx = r.readOperand();
    keyIdx = r.readOperand();
  }
  let jumpTo: number;
  if (op === 377) {
    const pos = r.pos;
    r.pos = pos + 1;
    jumpTo = r.pos + ((r.bytes[pos]! << 24) >> 24);
  } else {
    jumpTo = module.targetWidth === 2 ? r.readU16() : r.readU32();
  }
  const env = frame.environment;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    const keys = slots[kIdx] as Value[];
    let i = slots[iIdx] as number;
    const len = keys.length;
    const objValue = slots[oIdx];
    const targetObj =
      objValue === null || objValue === undefined
        ? undefined
        : Object(objValue);
    while (i < len) {
      const key = keys[i++]!;
      if (key in (targetObj as object)) {
        slots[iIdx] = i;
        slots[keyIdx] = key;
        r.pos = jumpTo;
        return;
      }
    }
    if (i >= len) slots[iIdx] = i;
    return;
  }
  const objCell = env[oIdx]!;
  const keysCell = env[kIdx]!;
  const indexCell = env[iIdx]!;
  if (!objCell.initialized || !keysCell.initialized || !indexCell.initialized) {
    throwTdzError();
  }
  const keys = keysCell.value as Value[];
  let i = indexCell.value as number;
  const len = keys.length;
  const objValue = objCell.value;
  const targetObj =
    objValue === null || objValue === undefined ? undefined : Object(objValue);
  while (i < len) {
    const key = keys[i++]!;
    if (key in (targetObj as object)) {
      indexCell.value = i;
      const keyCell = env[keyIdx]!;
      keyCell.value = key;
      keyCell.initialized = true;
      r.pos = jumpTo;
      return;
    }
  }
  if (i >= len) indexCell.value = i;
}

function iteratorStepValue(ctx: OpcodeContext): void {
  const { frame, reader: r } = ctx;
  // ITERATOR_STEP_VALUE：数组解构单步，读迭代器槽并缓存 done、压入 value。
  const itSlot = r.readOperand();
  const doneSlot = r.readOperand();
  const env = frame.environment;
  const iterCell = env[itSlot]!;
  if (!iterCell.initialized) throwTdzError();
  const iterator = iterCell.value;
  let done: Value;
  let value: Value;
  if (isFastIterator(iterator)) {
    const idx = iterator.idx++;
    if (idx < iterator.arr.length) {
      value = iterator.arr[idx];
      done = false;
    } else {
      value = undefined;
      done = true;
    }
  } else {
    const next = Reflect.get(Object(iterator), "next");
    frame.skipIteratorClose = true;
    const result = Reflect.apply(next, iterator, []);
    frame.skipIteratorClose = false;
    done = readIndexValue(frame, result, "done");
    value = done ? undefined : readIndexValue(frame, result, "value");
  }
  const doneCell = env[doneSlot]!;
  doneCell.value = done;
  doneCell.initialized = true;
  stPush(frame, value);
}

function cmpLocalIndexProp(ctx: OpcodeContext, op: number): void {
  const { frame, reader: r, module } = ctx;
  // CMP_LESS_THAN(_EQUAL)_LOCAL_INDEX_PROP：`first <(=) base[index][key]`。
  let firstIdx: number, baseIdx: number, indexIdx: number;
  if (r.operandWidth === 2) {
    const p = r.pos;
    r.pos = p + 6;
    firstIdx = r.bytes[p]! | (r.bytes[p + 1]! << 8);
    baseIdx = r.bytes[p + 2]! | (r.bytes[p + 3]! << 8);
    indexIdx = r.bytes[p + 4]! | (r.bytes[p + 5]! << 8);
  } else {
    firstIdx = r.readOperand();
    baseIdx = r.readOperand();
    indexIdx = r.readOperand();
  }
  const keyIdx = r.readOperand();
  let jumpTo: number;
  if (op === 380 || op === 382) {
    const pos = r.pos;
    r.pos = pos + 1;
    jumpTo = r.pos + ((r.bytes[pos]! << 24) >> 24);
  } else {
    jumpTo = module.targetWidth === 2 ? r.readU16() : r.readU32();
  }
  const env = frame.environment;
  let first: Value, base: Value, index: Value;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    first = slots[firstIdx];
    base = slots[baseIdx];
    index = slots[indexIdx];
  } else {
    const firstCell = env[firstIdx]!;
    const baseCell = env[baseIdx]!;
    const indexCell = env[indexIdx]!;
    if (
      !firstCell.initialized ||
      !baseCell.initialized ||
      !indexCell.initialized
    ) {
      throwTdzError();
    }
    first = firstCell.value;
    base = baseCell.value;
    index = indexCell.value;
  }
  const row = readIndexValue(frame, base, index);
  const prop = readIndexValue(
    frame,
    row,
    ctx.module.constants[keyIdx] as PropertyKey,
  );
  const result =
    op === 380 || op === 381
      ? (first as number) < (prop as number)
      : (first as number) <= (prop as number);
  if (!result) r.pos = jumpTo;
}

function cmpIndexPropConst(ctx: OpcodeContext, op: number): void {
  const { frame, reader: r, module } = ctx;
  // CMP_LESS_THAN_INDEX_PROP_CONST：`base[index][key] < constant`。
  let baseIdx: number, indexIdx: number, keyIdx: number;
  if (r.operandWidth === 2) {
    const p = r.pos;
    r.pos = p + 6;
    baseIdx = r.bytes[p]! | (r.bytes[p + 1]! << 8);
    indexIdx = r.bytes[p + 2]! | (r.bytes[p + 3]! << 8);
    keyIdx = r.bytes[p + 4]! | (r.bytes[p + 5]! << 8);
  } else {
    baseIdx = r.readOperand();
    indexIdx = r.readOperand();
    keyIdx = r.readOperand();
  }
  const constIdx = r.readOperand();
  let jumpTo: number;
  if (op === 384) {
    const pos = r.pos;
    r.pos = pos + 1;
    jumpTo = r.pos + ((r.bytes[pos]! << 24) >> 24);
  } else {
    jumpTo = module.targetWidth === 2 ? r.readU16() : r.readU32();
  }
  const env = frame.environment;
  let base: Value, index: Value, key: Value;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    base = slots[baseIdx];
    index = slots[indexIdx];
    key = slots[keyIdx];
  } else {
    const baseCell = env[baseIdx]!;
    const indexCell = env[indexIdx]!;
    const keyCell = env[keyIdx]!;
    if (
      !baseCell.initialized ||
      !indexCell.initialized ||
      !keyCell.initialized
    ) {
      throwTdzError();
    }
    base = baseCell.value;
    index = indexCell.value;
    key = keyCell.value;
  }
  const row = readIndexValue(frame, base, index);
  const value = readIndexValue(frame, row, key);
  if (!((value as number) < (module.constants[constIdx] as number))) {
    r.pos = jumpTo;
  }
}

function cmpIndexPropLocal(ctx: OpcodeContext, op: number): void {
  const { frame, reader: r, module } = ctx;
  // CMP_STRICT_EQUAL_INDEX_PROP_LOCAL：`base[index][key] === other`。
  let baseIdx: number, indexIdx: number, keyIdx: number, otherIdx: number;
  if (r.operandWidth === 2) {
    const p = r.pos;
    r.pos = p + 8;
    baseIdx = r.bytes[p]! | (r.bytes[p + 1]! << 8);
    indexIdx = r.bytes[p + 2]! | (r.bytes[p + 3]! << 8);
    keyIdx = r.bytes[p + 4]! | (r.bytes[p + 5]! << 8);
    otherIdx = r.bytes[p + 6]! | (r.bytes[p + 7]! << 8);
  } else {
    baseIdx = r.readOperand();
    indexIdx = r.readOperand();
    keyIdx = r.readOperand();
    otherIdx = r.readOperand();
  }
  let jumpTo: number;
  if (op === 386) {
    const pos = r.pos;
    r.pos = pos + 1;
    jumpTo = r.pos + ((r.bytes[pos]! << 24) >> 24);
  } else {
    jumpTo = module.targetWidth === 2 ? r.readU16() : r.readU32();
  }
  const env = frame.environment;
  let base: Value, index: Value, key: Value, other: Value;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    base = slots[baseIdx];
    index = slots[indexIdx];
    key = slots[keyIdx];
    other = slots[otherIdx];
  } else {
    const baseCell = env[baseIdx]!;
    const indexCell = env[indexIdx]!;
    const keyCell = env[keyIdx]!;
    const otherCell = env[otherIdx]!;
    if (
      !baseCell.initialized ||
      !indexCell.initialized ||
      !keyCell.initialized ||
      !otherCell.initialized
    ) {
      throwTdzError();
    }
    base = baseCell.value;
    index = indexCell.value;
    key = keyCell.value;
    other = otherCell.value;
  }
  const row = readIndexValue(frame, base, index);
  const value = readIndexValue(frame, row, key);
  if (value !== other) r.pos = jumpTo;
}

function typeofPropertyEqConst(ctx: OpcodeContext, op: number): void {
  const { frame, reader: r, module } = ctx;
  // TYPEOF_PROPERTY_STRICT_EQUAL_CONST：`typeof base[key] === constant`。
  let baseIdx: number, keyIdx: number;
  if (r.operandWidth === 2) {
    const p = r.pos;
    r.pos = p + 4;
    baseIdx = r.bytes[p]! | (r.bytes[p + 1]! << 8);
    keyIdx = r.bytes[p + 2]! | (r.bytes[p + 3]! << 8);
  } else {
    baseIdx = r.readOperand();
    keyIdx = r.readOperand();
  }
  const constIdx = r.readOperand();
  let jumpTo: number;
  if (op === 388) {
    const pos = r.pos;
    r.pos = pos + 1;
    jumpTo = r.pos + ((r.bytes[pos]! << 24) >> 24);
  } else {
    jumpTo = module.targetWidth === 2 ? r.readU16() : r.readU32();
  }
  const env = frame.environment;
  let base: Value, key: Value;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    base = slots[baseIdx];
    key = slots[keyIdx];
  } else {
    const baseCell = env[baseIdx]!;
    const keyCell = env[keyIdx]!;
    if (!baseCell.initialized || !keyCell.initialized) {
      throwTdzError();
    }
    base = baseCell.value;
    key = keyCell.value;
  }
  const prop = readIndexValue(frame, base, key);
  if (typeof prop !== module.constants[constIdx]) r.pos = jumpTo;
}

function incCmpLocalIndexProp(ctx: OpcodeContext, op: number): void {
  const { frame, reader: r, module } = ctx;
  // INC_CMP_LESS_THAN(_EQUAL)_LOCAL_INDEX_PROP：`first++` 后比较
  // `first <(=) base[index][key]`，为真跳转（循环回边融合）。
  let firstIdx: number, baseIdx: number, indexIdx: number;
  if (r.operandWidth === 2) {
    const p = r.pos;
    r.pos = p + 6;
    firstIdx = r.bytes[p]! | (r.bytes[p + 1]! << 8);
    baseIdx = r.bytes[p + 2]! | (r.bytes[p + 3]! << 8);
    indexIdx = r.bytes[p + 4]! | (r.bytes[p + 5]! << 8);
  } else {
    firstIdx = r.readOperand();
    baseIdx = r.readOperand();
    indexIdx = r.readOperand();
  }
  const keyIdx = r.readOperand();
  let jumpTo: number;
  if (op === 393 || op === 395) {
    const pos = r.pos;
    r.pos = pos + 1;
    jumpTo = r.pos + ((r.bytes[pos]! << 24) >> 24);
  } else {
    jumpTo = module.targetWidth === 2 ? r.readU16() : r.readU32();
  }
  const env = frame.environment;
  let first: Value, base: Value, index: Value;
  if (env.constructor !== EnvironmentRecord) {
    const slots = env as unknown as Value[];
    const numeric = toNumeric(slots[firstIdx]);
    first =
      typeof numeric === "bigint" ? numeric + 1n : (numeric as number) + 1;
    slots[firstIdx] = first;
    base = slots[baseIdx];
    index = slots[indexIdx];
  } else {
    const firstCell = env[firstIdx]!;
    if (!firstCell.initialized) {
      throwTdzError();
    }
    const numeric = toNumeric(firstCell.value);
    if (firstCell.constant === true) {
      throwConstAssignError();
    }
    if (firstCell.fnNameBinding === true) {
      if (frame.strict) {
        throwConstAssignError();
      }
    } else if (firstCell.tdz === true && !firstCell.initialized) {
      throwTdzError();
    } else {
      firstCell.value =
        typeof numeric === "bigint" ? numeric + 1n : (numeric as number) + 1;
      firstCell.initialized = true;
    }
    first = firstCell.value;
    const baseCell = env[baseIdx]!;
    const indexCell = env[indexIdx]!;
    if (!baseCell.initialized || !indexCell.initialized) {
      throwTdzError();
    }
    base = baseCell.value;
    index = indexCell.value;
  }
  const row = readIndexValue(frame, base, index);
  const prop = readIndexValue(
    frame,
    row,
    module.constants[keyIdx] as PropertyKey,
  );
  const result =
    op === 393 || op === 394
      ? (first as number) < (prop as number)
      : (first as number) <= (prop as number);
  if (result) r.pos = jumpTo;
}

/** Opcode → 处理器。 */
export const loopsFeatureHandlers: Record<number, OpcodeHandler> = {
  377: (ctx) => forInStep(ctx, 377),
  378: (ctx) => forInStep(ctx, 378),
  379: (ctx) => iteratorStepValue(ctx),
  380: (ctx) => cmpLocalIndexProp(ctx, 380),
  381: (ctx) => cmpLocalIndexProp(ctx, 381),
  382: (ctx) => cmpLocalIndexProp(ctx, 382),
  383: (ctx) => cmpLocalIndexProp(ctx, 383),
  384: (ctx) => cmpIndexPropConst(ctx, 384),
  385: (ctx) => cmpIndexPropConst(ctx, 385),
  386: (ctx) => cmpIndexPropLocal(ctx, 386),
  387: (ctx) => cmpIndexPropLocal(ctx, 387),
  388: (ctx) => typeofPropertyEqConst(ctx, 388),
  389: (ctx) => typeofPropertyEqConst(ctx, 389),
  393: (ctx) => incCmpLocalIndexProp(ctx, 393),
  394: (ctx) => incCmpLocalIndexProp(ctx, 394),
  395: (ctx) => incCmpLocalIndexProp(ctx, 395),
  396: (ctx) => incCmpLocalIndexProp(ctx, 396),
};
