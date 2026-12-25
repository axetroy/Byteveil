/**
 * 位运算链识别与编排（编译期）。
 *
 * 把基本块内连续的位运算语句（`load-local` / `load-local2` / `push-const` /
 * 位运算 `binary` / 位运算 `binary-const` / `store-local`）合并成一条
 * BITWISE_CHAIN 指令，运行时只做一次分发、在轻量计划循环里完成全部运算。
 *
 * 这里只做形状匹配与计划编码，不判断语义安全性：计划里的每个微操作与
 * 原始指令一一对应（只做等价合并），读写的 TDZ / const / NFE 检查仍由
 * 运行时按原顺序执行。
 */

import type { BindingId } from "../analysis/binding.js";
import type { Constant } from "./container.js";
import type { BinaryOperator, IRInstruction } from "../ir/nodes.js";
import {
  PLAN_BINOP_BASE,
  PLAN_BINOP_CONST_BASE,
  PLAN_BINOP_LOCALS_BASE,
  PLAN_LOCAL_BINOP_CONST_BASE,
  PLAN_PUSH_CONST,
  PLAN_PUSH_LOCAL,
  PLAN_STORE_LOCAL,
} from "./bitwise-plan.js";

/** 位运算符 → 计划中的运算符序号（与 `& | ^ << >> >>>` 顺序一致）。 */
const OPERATOR_CODE: Partial<Record<BinaryOperator, number>> = {
  "&": 0,
  "|": 1,
  "^": 2,
  "<<": 3,
  ">>": 4,
  ">>>": 5,
};

/** 至少覆盖的 IR 指令条数：条数太少时，单次计划循环不比自己分发更划算。 */
const MIN_CHAIN_LENGTH = 3;

export interface BitwiseChainMatch {
  /** 被这条指令替代的原始 IR 指令条数。 */
  readonly consumed: number;
  /** 存入常量池的计划字节串。 */
  readonly plan: string;
}

/**
 * 从 `instructions[start]` 起尝试匹配一条位运算链。
 *
 * 规则：按顺序吃掉允许的指令并跟踪相对栈深度，只接受不跌破基线的前缀；
 * 取最后一个回到基线（净栈效应为 0）的位置作为链尾，连续的多条语句合并成
 * 一条链。链里必须至少包含一个位运算，避免把普通的搬运语句卷进来。
 */
export function matchBitwiseChain(
  instructions: readonly IRInstruction[],
  start: number,
  resolveSlot: (binding: BindingId) => number,
  addConstant: (value: Constant) => number,
): BitwiseChainMatch | undefined {
  let depth = 0;
  let lastBalanced = -1;
  let index = start;
  scan: while (index < instructions.length) {
    const instruction = instructions[index]!;
    switch (instruction.op) {
      case "load-local":
        depth += 1;
        break;
      case "load-local2":
        depth += 2;
        break;
      case "push-const":
        depth += 1;
        break;
      case "binary": {
        if (OPERATOR_CODE[instruction.operator] === undefined || depth < 2) {
          break scan;
        }
        depth -= 1;
        break;
      }
      case "binary-const": {
        if (OPERATOR_CODE[instruction.operator] === undefined || depth < 1) {
          break scan;
        }
        break;
      }
      case "store-local": {
        if (depth < 1) break scan;
        depth -= 1;
        break;
      }
      default:
        break scan;
    }
    index++;
    // 回到基线只可能发生在 store-local 之后，此时是一条完整语句的边界。
    if (depth === 0) lastBalanced = index;
  }
  if (lastBalanced < 0) return undefined;
  const consumed = lastBalanced - start;
  if (consumed < MIN_CHAIN_LENGTH) return undefined;
  // 链里必须至少有一个位运算（只在最终选定的前缀里判断：扫描段可能还包含
  // 未平衡的尾段，不能把它算进来）。
  let hasBitwise = false;
  for (let i = start; i < lastBalanced; i++) {
    const instruction = instructions[i]!;
    if (
      (instruction.op === "binary" || instruction.op === "binary-const") &&
      OPERATOR_CODE[instruction.operator] !== undefined
    ) {
      hasBitwise = true;
      break;
    }
  }
  if (!hasBitwise) return undefined;

  // 第二遍：生成微操作并做计划级窥孔合并。
  // 形如 [op, a, b]；a/b 的含义随 op 分段而定。
  const steps: [number, number, number][] = [];
  const pushBinop = (code: number): void => {
    const n = steps.length;
    if (n >= 2) {
      const second = steps[n - 1]!;
      const first = steps[n - 2]!;
      // `PUSH_LOCAL a; PUSH_LOCAL b; BINOP` → `BINOP_LOCALS a b`
      if (first[0] === PLAN_PUSH_LOCAL && second[0] === PLAN_PUSH_LOCAL) {
        steps.length = n - 2;
        steps.push([PLAN_BINOP_LOCALS_BASE + code, first[1], second[1]]);
        return;
      }
    }
    steps.push([PLAN_BINOP_BASE + code, 0, 0]);
  };
  const pushBinopConst = (code: number, constIndex: number): void => {
    const n = steps.length;
    if (n >= 1 && steps[n - 1]![0] === PLAN_PUSH_LOCAL) {
      // `PUSH_LOCAL a; BINOP_CONST k` → `LOCAL_BINOP_CONST a k`
      const local = steps[n - 1]!;
      steps.length = n - 1;
      steps.push([PLAN_LOCAL_BINOP_CONST_BASE + code, local[1], constIndex]);
      return;
    }
    steps.push([PLAN_BINOP_CONST_BASE + code, constIndex, 0]);
  };

  for (let i = start; i < lastBalanced; i++) {
    const instruction = instructions[i]!;
    switch (instruction.op) {
      case "load-local":
        steps.push([PLAN_PUSH_LOCAL, resolveSlot(instruction.binding), 0]);
        break;
      case "load-local2":
        steps.push([PLAN_PUSH_LOCAL, resolveSlot(instruction.first), 0]);
        steps.push([PLAN_PUSH_LOCAL, resolveSlot(instruction.second), 0]);
        break;
      case "push-const":
        steps.push([PLAN_PUSH_CONST, addConstant(instruction.value), 0]);
        break;
      case "binary":
        pushBinop(OPERATOR_CODE[instruction.operator]!);
        break;
      case "binary-const":
        pushBinopConst(
          OPERATOR_CODE[instruction.operator]!,
          addConstant(instruction.value),
        );
        break;
      case "store-local":
        steps.push([PLAN_STORE_LOCAL, resolveSlot(instruction.binding), 0]);
        break;
    }
  }

  // 编码：op 1 字节 + 操作数各 2 字节（小端），字节作为字符码拼成字符串。
  let plan = "";
  for (const [op, a, b] of steps) {
    plan += String.fromCharCode(op);
    if (op >= PLAN_BINOP_CONST_BASE) {
      plan += String.fromCharCode(a & 0xff, (a >>> 8) & 0xff);
      if (op >= PLAN_BINOP_LOCALS_BASE) {
        plan += String.fromCharCode(b & 0xff, (b >>> 8) & 0xff);
      }
    }
  }
  return { consumed, plan };
}
