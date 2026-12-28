/**
 * BITWISE_CHAIN 计划执行器（CSP 安全版）。
 *
 * 计划把连续的读槽 / 常量 / 位运算 / 写槽编排成微操作序列，运行时只做一次
 * opcode 分发后在同一处理器内按定长三元组跑完整段计算，省去逐指令经 step
 * 分发与栈顶边界检查。求值顺序与逐条展开一致：读槽 TDZ → 取常量 → JS 原生
 * 位运算（含 BigInt / valueOf）→ 写槽的 constant / fnNameBinding / tdz 检查；
 * 计划净栈效应为 0，因此不碰 `frame.stack` 与 `frame.sp`。
 *
 * 原实现按计划在首次执行时用 `new Function` 生成直线 JS 函数，违反严格 CSP
 * 的 no-unsafe-eval；改为解释已解码的计划，保证运行时零动态代码执行。
 */

import {
  PLAN_BINOP_CONST_BASE,
  PLAN_BINOP_LOCALS_BASE,
  PLAN_LOCAL_BINOP_CONST_BASE,
  PLAN_PUSH_LOCAL,
  PLAN_PUSH_CONST,
  PLAN_STORE_LOCAL,
} from "../../bytecode/bitwise-plan.js";
import { throwConstAssignError, throwTdzError } from "./errors.js";
import type { EnvironmentRecord } from "../frame.js";
import type { Value, VMFrame } from "./types.js";

/** 与编译器 OPERATOR_CODE 顺序一致的 JS 位运算，保留原生 BigInt / valueOf 语义。 */
const OPERATORS = [
  (a: Value, b: Value): Value => (a as number) & (b as number),
  (a: Value, b: Value): Value => (a as number) | (b as number),
  (a: Value, b: Value): Value => (a as number) ^ (b as number),
  (a: Value, b: Value): Value => (a as number) << (b as number),
  (a: Value, b: Value): Value => (a as number) >> (b as number),
  (a: Value, b: Value): Value => (a as number) >>> (b as number),
];

export type BitwisePlanRunner = (
  frame: VMFrame,
  constants: readonly Value[],
  env: EnvironmentRecord | readonly Value[],
  isCellEnv: boolean,
) => void;

/**
 * 返回已解码计划的专用执行器（按 planIndex 缓存在 Runtime 上，避免重复解码）。
 * 临时栈按计划最大深度一次性分配；Cell 环境 / 裸值平坦帧各走一条分支。
 */
export function compileBitwisePlan(plan: readonly number[]): BitwisePlanRunner {
  const maxDepth = Math.ceil(plan.length / 3) + 1;
  return (frame, constants, env, isCellEnv) => {
    // 每次调用独立分配：用户 valueOf 可能重入 VM 并再次执行同一计划。
    const temps: Value[] = new Array(maxDepth);
    let depth = 0;
    if (isCellEnv) {
      const cells = env as EnvironmentRecord;
      for (let pc = 0; pc < plan.length; pc += 3) {
        const op = plan[pc]!;
        const a = plan[pc + 1]!;
        const b = plan[pc + 2]!;
        if (op < PLAN_BINOP_CONST_BASE) {
          depth--;
          temps[depth - 1] = OPERATORS[op]!(temps[depth - 1]!, temps[depth]!);
        } else if (op === PLAN_PUSH_LOCAL) {
          const c = cells[a]!;
          if (!c.initialized) throwTdzError();
          temps[depth++] = c.value;
        } else if (op === PLAN_PUSH_CONST) {
          temps[depth++] = constants[a]!;
        } else if (op === PLAN_STORE_LOCAL) {
          depth--;
          const c = cells[a]!;
          if (c.constant === true) throwConstAssignError();
          if (c.fnNameBinding === true) {
            if (frame.strict) throwConstAssignError();
          } else {
            if (c.tdz === true && !c.initialized) throwTdzError();
            c.value = temps[depth]!;
            c.initialized = true;
          }
        } else if (op < PLAN_BINOP_LOCALS_BASE) {
          temps[depth - 1] = OPERATORS[op - PLAN_BINOP_CONST_BASE]!(
            temps[depth - 1]!,
            constants[a]!,
          );
        } else if (op < PLAN_LOCAL_BINOP_CONST_BASE) {
          const c = cells[a]!;
          if (!c.initialized) throwTdzError();
          const d = cells[b]!;
          if (!d.initialized) throwTdzError();
          temps[depth++] = OPERATORS[op - PLAN_BINOP_LOCALS_BASE]!(
            c.value,
            d.value,
          );
        } else {
          const c = cells[a]!;
          if (!c.initialized) throwTdzError();
          temps[depth++] = OPERATORS[op - PLAN_LOCAL_BINOP_CONST_BASE]!(
            c.value,
            constants[b]!,
          );
        }
      }
    } else {
      const values = env as Value[];
      for (let pc = 0; pc < plan.length; pc += 3) {
        const op = plan[pc]!;
        const a = plan[pc + 1]!;
        const b = plan[pc + 2]!;
        if (op < PLAN_BINOP_CONST_BASE) {
          depth--;
          temps[depth - 1] = OPERATORS[op]!(temps[depth - 1]!, temps[depth]!);
        } else if (op === PLAN_PUSH_LOCAL) {
          temps[depth++] = values[a]!;
        } else if (op === PLAN_PUSH_CONST) {
          temps[depth++] = constants[a]!;
        } else if (op === PLAN_STORE_LOCAL) {
          depth--;
          values[a] = temps[depth]!;
        } else if (op < PLAN_BINOP_LOCALS_BASE) {
          temps[depth - 1] = OPERATORS[op - PLAN_BINOP_CONST_BASE]!(
            temps[depth - 1]!,
            constants[a]!,
          );
        } else if (op < PLAN_LOCAL_BINOP_CONST_BASE) {
          temps[depth++] = OPERATORS[op - PLAN_BINOP_LOCALS_BASE]!(
            values[a]!,
            values[b]!,
          );
        } else {
          temps[depth++] = OPERATORS[op - PLAN_LOCAL_BINOP_CONST_BASE]!(
            values[a]!,
            constants[b]!,
          );
        }
      }
    }
  };
}
