/**
 * BITWISE_CHAIN 计划编译器：把编译期编排的微操作序列一次性编译成专用 JS 函数。
 *
 * 原先每条 BITWISE_CHAIN 执行都要在嵌套 switch 里逐条解码三元组，并从
 * `frame.stack` 反复压弹中间值；这里在首次执行时按计划生成等价的直线代码，
 * 用少量局部变量保存栈值，之后每轮只调用一个专用函数。
 *
 * 求值顺序与旧解释器逐项一致：读槽 TDZ → 取常量 → JS 原生位运算（含 BigInt /
 * valueOf）→ 写槽的 constant / fnNameBinding / tdz 检查；计划净栈效应为 0，
 * 因此不碰 `frame.stack` 与 `frame.sp`（异常路径会由 step 统一清空栈）。
 *
 * 生成代码统一用空格拼接语句：内嵌运行时被压成单行产物，字符串里出现字面
 * 换行会让 `check-runtime-strings` 的单行门禁失败（esbuild 会把 `\n` 折叠成
 * 带真实换行的模板字符串）。
 */

import {
  PLAN_BINOP_CONST_BASE,
  PLAN_BINOP_LOCALS_BASE,
  PLAN_LOCAL_BINOP_CONST_BASE,
  PLAN_PUSH_CONST,
  PLAN_PUSH_LOCAL,
  PLAN_STORE_LOCAL,
} from "../../bytecode/bitwise-plan.js";
import { throwConstAssignError, throwTdzError } from "./errors.js";
import type { EnvironmentRecord } from "../frame.js";
import type { Value, VMFrame } from "./types.js";

/** 与编译器 OPERATOR_CODE 顺序一致的 JS 位运算符。 */
const OPERATORS = ["&", "|", "^", "<<", ">>", ">>>"] as const;

export type BitwisePlanRunner = (
  frame: VMFrame,
  constants: readonly Value[],
  env: EnvironmentRecord | readonly Value[],
  isCellEnv: boolean,
) => void;

interface EmittedPlan {
  readonly code: string;
  readonly maxDepth: number;
}

/** 按「Cell 环境 / 裸值平坦帧」两种形态生成直线代码。 */
function emitPlan(plan: readonly number[], isCellEnv: boolean): EmittedPlan {
  const lines: string[] = [];
  let depth = 0;
  let maxDepth = 0;
  const push = (expr: string): void => {
    const name = `t${depth++}`;
    if (depth > maxDepth) maxDepth = depth;
    lines.push(`${name} = ${expr};`);
  };
  const operator = (code: number): string => {
    const op = OPERATORS[code];
    if (op === undefined) throw new Error("invalid bitwise plan operator");
    return op;
  };

  for (let pc = 0; pc < plan.length; pc += 3) {
    const op = plan[pc]!;
    const a = plan[pc + 1]!;
    const b = plan[pc + 2]!;
    if (op < PLAN_BINOP_CONST_BASE) {
      // 栈 [left, right] → [left op right]
      depth--;
      lines.push(`t${depth - 1} = t${depth - 1} ${operator(op)} t${depth};`);
    } else if (op === PLAN_PUSH_LOCAL) {
      if (isCellEnv) {
        lines.push(`c = env[${a}]; if (!c.initialized) throwTdzError();`);
        push("c.value");
      } else {
        push(`env[${a}]`);
      }
    } else if (op === PLAN_PUSH_CONST) {
      push(`constants[${a}]`);
    } else if (op === PLAN_STORE_LOCAL) {
      depth--;
      if (isCellEnv) {
        lines.push(
          `c = env[${a}];`,
          "if (c.constant === true) throwConstAssignError();",
          "if (c.fnNameBinding === true) {",
          "  if (frame.strict) throwConstAssignError();",
          "} else {",
          "  if (c.tdz === true && !c.initialized) throwTdzError();",
          `  c.value = t${depth};`,
          "  c.initialized = true;",
          "}",
        );
      } else {
        lines.push(`env[${a}] = t${depth};`);
      }
    } else if (op < PLAN_BINOP_LOCALS_BASE) {
      // 栈顶与常量运算
      lines.push(
        `t${depth - 1} = t${depth - 1} ${operator(
          op - PLAN_BINOP_CONST_BASE,
        )} constants[${a}];`,
      );
    } else if (op < PLAN_LOCAL_BINOP_CONST_BASE) {
      // 两个局部槽直接运算并压栈：读 a、读 b 的 TDZ 顺序与展开一致。
      const sym = operator(op - PLAN_BINOP_LOCALS_BASE);
      if (isCellEnv) {
        lines.push(
          `la = env[${a}]; if (!la.initialized) throwTdzError();`,
          `lb = env[${b}]; if (!lb.initialized) throwTdzError();`,
        );
        push(`la.value ${sym} lb.value`);
      } else {
        push(`env[${a}] ${sym} env[${b}]`);
      }
    } else {
      // 局部槽与常量直接运算并压栈。
      const sym = operator(op - PLAN_LOCAL_BINOP_CONST_BASE);
      if (isCellEnv) {
        lines.push(`c = env[${a}]; if (!c.initialized) throwTdzError();`);
        push(`c.value ${sym} constants[${b}]`);
      } else {
        push(`env[${a}] ${sym} constants[${b}]`);
      }
    }
  }
  return { code: lines.join(" "), maxDepth };
}

/**
 * 生成并缓存计划专用函数。
 *
 * `new Function` 在运行时已有先例（arguments 构造与全局赋值桥接），这里只把
 * 编译期已知的微操作拼成直线代码；异常辅助函数以参数注入，不访问全局作用域。
 */
export function compileBitwisePlan(plan: readonly number[]): BitwisePlanRunner {
  const cell = emitPlan(plan, true);
  const flat = emitPlan(plan, false);
  const maxDepth = Math.max(cell.maxDepth, flat.maxDepth);
  const decls: string[] = [];
  for (let i = 0; i < maxDepth; i++) decls.push(`t${i}`);
  decls.push("c", "la", "lb");
  const body =
    '"use strict"; let ' +
    decls.join(", ") +
    "; if (isCellEnv) { " +
    cell.code +
    " } else { " +
    flat.code +
    " }";
  const fn = new Function(
    "frame",
    "constants",
    "env",
    "isCellEnv",
    "throwTdzError",
    "throwConstAssignError",
    body,
  ) as (
    frame: VMFrame,
    constants: readonly Value[],
    env: EnvironmentRecord | readonly Value[],
    isCellEnv: boolean,
    tdz: () => never,
    constAssign: () => never,
  ) => void;
  return (frame, constants, env, isCellEnv) =>
    fn(frame, constants, env, isCellEnv, throwTdzError, throwConstAssignError);
}
