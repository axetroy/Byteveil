/**
 * 循环计划（LOOP_PLAN）的 IR 节点与辅助函数。
 *
 * 简单计数循环（`for` / `do…while` / 数组 `for…of` 快路径）在 IR 融合后每轮
 * 只剩一条循环步超级指令；本 pass 再把「循环头条件 + 循环步」整段合并成一条
 * `loop-plan` 指令，编译期把循环参数编成常量池计划字符串，运行时一次分发内
 * 在紧凑的 JS `while` 循环里跑完整段循环，省去每轮的 opcode 分发与操作数解码。
 *
 * 计划里只保存物理槽位号与内联的常量值，不引用常量池下标——常量池扰动会
 * 整体移动计划字符串本身，内部下标若存在就会失效。
 */

import type { BindingId } from "../analysis/binding.js";
import type { Constant } from "../bytecode/container.js";

export type LoopPlanArithOperator = "+" | "-" | "*" | "/" | "%";

/** `accum-local-loop-step` 的 `*` 是「累加 first * index」，不是自乘。 */
export type LoopPlanLocalAccumOperator = "+" | "*";

export type LoopPlanInstruction =
  | {
      readonly op: "loop-plan";
      readonly kind: "accum-local";
      readonly precheck: boolean;
      readonly target: BindingId;
      readonly first: BindingId;
      readonly index: BindingId;
      readonly bound: BindingId;
      readonly operator: LoopPlanLocalAccumOperator;
    }
  | {
      readonly op: "loop-plan";
      readonly kind: "accum-local-const";
      readonly precheck: boolean;
      readonly target: BindingId;
      readonly first: BindingId;
      readonly index: BindingId;
      readonly value: Constant;
    }
  | {
      readonly op: "loop-plan";
      readonly kind: "accum-const";
      readonly precheck: boolean;
      readonly target: BindingId;
      readonly index: BindingId;
      readonly bound: BindingId;
      readonly value: Constant;
      readonly operator: LoopPlanArithOperator;
    }
  | {
      readonly op: "loop-plan";
      readonly kind: "accum-local-arith";
      readonly precheck: boolean;
      readonly target: BindingId;
      readonly first: BindingId;
      readonly index: BindingId;
      readonly bound: BindingId;
      readonly operator: LoopPlanArithOperator;
    }
  | {
      readonly op: "loop-plan";
      readonly kind: "accum-local-mul-const";
      readonly precheck: boolean;
      readonly target: BindingId;
      readonly index: BindingId;
      readonly bound: BindingId;
      readonly value: Constant;
    }
  | {
      readonly op: "loop-plan";
      readonly kind: "accum-index";
      readonly precheck: boolean;
      readonly target: BindingId;
      readonly base: BindingId;
      readonly index: BindingId;
      readonly key: Constant;
    }
  | {
      readonly op: "loop-plan";
      readonly kind: "array-for-of";
      readonly precheck: false;
      readonly arr: BindingId;
      readonly index: BindingId;
      readonly binding: BindingId;
      readonly target: BindingId;
    };

/** 计划内读取（含读改写）的绑定。 */
export function loopPlanReads(plan: LoopPlanInstruction): BindingId[] {
  switch (plan.kind) {
    case "accum-local":
      return [plan.target, plan.first, plan.index, plan.bound];
    case "accum-local-const":
      return [plan.target, plan.first, plan.index];
    case "accum-const":
      return [plan.target, plan.index, plan.bound];
    case "accum-local-arith":
      return [plan.target, plan.first, plan.index, plan.bound];
    case "accum-local-mul-const":
      return [plan.target, plan.index, plan.bound];
    case "accum-index":
      return [plan.target, plan.base, plan.index];
    case "array-for-of":
      return [plan.arr, plan.index, plan.binding, plan.target];
  }
}

/** 计划内写入的绑定（累加目标与索引槽等）。 */
export function loopPlanWrites(plan: LoopPlanInstruction): BindingId[] {
  switch (plan.kind) {
    case "accum-local":
    case "accum-local-const":
    case "accum-const":
    case "accum-local-arith":
    case "accum-local-mul-const":
    case "accum-index":
      return [plan.target, plan.index];
    case "array-for-of":
      return [plan.index, plan.binding, plan.target];
  }
}

/** 按绑定映射重写计划中的全部槽位（槽位复用与重定位共用）。 */
export function remapLoopPlan(
  plan: LoopPlanInstruction,
  map: (binding: BindingId) => BindingId,
): LoopPlanInstruction {
  switch (plan.kind) {
    case "accum-local":
      return {
        ...plan,
        target: map(plan.target),
        first: map(plan.first),
        index: map(plan.index),
        bound: map(plan.bound),
      };
    case "accum-local-const":
      return {
        ...plan,
        target: map(plan.target),
        first: map(plan.first),
        index: map(plan.index),
      };
    case "accum-const":
      return {
        ...plan,
        target: map(plan.target),
        index: map(plan.index),
        bound: map(plan.bound),
      };
    case "accum-local-arith":
      return {
        ...plan,
        target: map(plan.target),
        first: map(plan.first),
        index: map(plan.index),
        bound: map(plan.bound),
      };
    case "accum-local-mul-const":
      return {
        ...plan,
        target: map(plan.target),
        index: map(plan.index),
        bound: map(plan.bound),
      };
    case "accum-index":
      return {
        ...plan,
        target: map(plan.target),
        base: map(plan.base),
        index: map(plan.index),
      };
    case "array-for-of":
      return {
        ...plan,
        arr: map(plan.arr),
        index: map(plan.index),
        binding: map(plan.binding),
        target: map(plan.target),
      };
  }
}
