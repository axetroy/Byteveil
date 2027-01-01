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

/**
 * 程序计划内跳转目标哨兵：跳出整段循环（break），不执行隐式索引步进与
 * 条件重查。正常目标为程序内 pc 下标（非负）。
 */
export const LOOP_PROGRAM_BREAK_TARGET = -1;

/** `accum-local-loop-step` 的 `*` 是「累加 first * index」，不是自乘。 */
export type LoopPlanLocalAccumOperator = "+" | "*";

/** 循环体小计划支持的二元运算符（排除会抛错 / 触发用户代码的 in / instanceof）。 */
export type LoopProgramBinaryOperator =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "**"
  | "==="
  | "!=="
  | "=="
  | "!="
  | "<"
  | ">"
  | "<="
  | ">="
  | "&"
  | "|"
  | "^"
  | "<<"
  | ">>"
  | ">>>";

export type LoopProgramUnaryOperator =
  "-" | "+" | "!" | "typeof" | "void" | "~";

export type LoopProgramAccumOperator =
  "+" | "-" | "*" | "/" | "%" | "&" | "|" | "^" | "<<" | ">>" | ">>>";

/**
 * 循环体小计划指令：直线型（无分支、无调用、无属性访问）的纯运算序列。
 *
 * 运行时在专用闭包里用小型栈机一次跑完整段循环，省去每轮多条字节码指令的
 * 分发与操作数解码；运算符本身仍是原生 JS 运算，语义（ToPrimitive / BigInt /
 * 抛错时机）与展开一致。
 */
export type LoopProgramOp =
  | { readonly op: "load"; readonly slot: BindingId }
  | {
      readonly op: "load2";
      readonly first: BindingId;
      readonly second: BindingId;
    }
  | { readonly op: "push"; readonly value: Constant }
  | { readonly op: "store"; readonly slot: BindingId }
  | { readonly op: "binary"; readonly operator: LoopProgramBinaryOperator }
  | {
      readonly op: "binary-const";
      readonly operator: LoopProgramBinaryOperator;
      readonly value: Constant;
    }
  | { readonly op: "unary"; readonly operator: LoopProgramUnaryOperator }
  | {
      readonly op: "accum-local";
      readonly first: BindingId;
      readonly second: BindingId;
      readonly operator: LoopProgramAccumOperator;
    }
  | {
      readonly op: "accum-const";
      readonly slot: BindingId;
      readonly operator: LoopProgramAccumOperator;
      readonly value: Constant;
    }
  | {
      readonly op: "accum-mul-const";
      readonly target: BindingId;
      readonly first: BindingId;
      readonly value: Constant;
    }
  | { readonly op: "inc"; readonly slot: BindingId; readonly delta: 1 | -1 }
  /** 槽位赋值：`slot(dst) = slot(src)`（由 `load src; store dst` 融合）。 */
  | { readonly op: "assign"; readonly dst: BindingId; readonly src: BindingId }
  /**
   * 槽位二元运算：`slot(dst) = slot(left) op slot(right)`，按 left → right →
   * 运算 → 写 dst 的原展开顺序执行（含 TDZ / 写保护检查）。
   */
  | {
      readonly op: "binary-local";
      readonly dst: BindingId;
      readonly left: BindingId;
      readonly right: BindingId;
      readonly operator: LoopProgramBinaryOperator;
    }
  /** 槽位-常量二元运算：`slot(dst) = slot(src) op value`。 */
  | {
      readonly op: "binary-const-local";
      readonly dst: BindingId;
      readonly src: BindingId;
      readonly operator: LoopProgramBinaryOperator;
      readonly value: Constant;
    }
  /**
   * 嵌套二元累加：`dst = dst outer (a inner b)`。
   *
   * 对应 `load2 dst a; load b; inner; outer; store dst` 的固定形状（如
   * `s += obj.a + obj.b` 标量替换后的 s += a + b），读 dst/a/b 的顺序与运算
   * 顺序与展开一致，一次指令完成整棵小表达式并写回 dst。
   */
  | {
      readonly op: "accum-nested";
      readonly dst: BindingId;
      readonly a: BindingId;
      readonly b: BindingId;
      readonly inner: LoopProgramBinaryOperator;
      readonly outer: LoopProgramBinaryOperator;
    }
  /**
   * 带常量右叶的嵌套累加：`dst = dst outer (a inner value)`。
   *
   * 对应 `load2 dst a; binary-const inner value; binary outer; store dst`
   * （如 `s = s + (i + 1)` / `r = r ^ (i & 3)`）。
   */
  | {
      readonly op: "accum-nested-const";
      readonly dst: BindingId;
      readonly a: BindingId;
      readonly inner: LoopProgramBinaryOperator;
      readonly value: Constant;
      readonly outer: LoopProgramBinaryOperator;
    }
  /**
   * 三层嵌套二元累加：`dst = dst outer ((a p1 b) p2 c)`。
   *
   * 对应 `load2 dst a; load b; p1; load c; p2; outer; store dst`（如数组展开
   * 标量替换后的 `s += arr[0] + arr[1] + arr[2]`）：在 p1 之后才读取 c，
   * 与栈机展开语义保持一致。
   */
  | {
      readonly op: "accum-nested3";
      readonly dst: BindingId;
      readonly a: BindingId;
      readonly b: BindingId;
      readonly c: BindingId;
      readonly p1: LoopProgramBinaryOperator;
      readonly p2: LoopProgramBinaryOperator;
      readonly outer: LoopProgramBinaryOperator;
    }
  | { readonly op: "resolve-array-spread"; readonly count: number }
  /**
   * 整数跳表累加分派：从 mini 栈顶弹出判别值，按连续整数表选择常量，
   * 对 `slot` 做 `slot = slot op delta`（对应 `switch (x) { case 0: s += a; ... }`）。
   *
   * 匹配规则与 SWITCH_INT_TABLE 完全一致：仅 `typeof 判别值 === "number"`、
   * `值 >= min`、`idx = 值 - min` 为整数且 `< values.length` 时命中，否则取默认
   * 常量。运算本身仍是原生 JS 运算符，TDZ / const / NFE 写保护按 Cell 路径检查。
   */
  | {
      readonly op: "switch-accum";
      readonly slot: BindingId;
      readonly operator: LoopProgramAccumOperator;
      readonly min: number;
      readonly values: readonly Constant[];
      readonly defaultValue: Constant;
    }
  /** 栈上动态键属性读取：弹出 `[base, key]` 压入 `base[key]`（属性访问语义同 GET_PROPERTY）。 */
  | { readonly op: "get-property" }
  /**
   * 可选中属性读取：`target = source == null ? undefined : source[key]`（由 `?.` 判空菱形融合）。
   */
  | {
      readonly op: "optional-get";
      readonly source: BindingId;
      readonly target: BindingId;
      readonly key: Constant;
    }
  /**
   * 空值合并常量选择：`slot = slot == null ? value : slot`（由 `??` 判空菱形融合）。
   */
  | {
      readonly op: "nullish-select";
      readonly slot: BindingId;
      readonly value: Constant;
    }
  /** 无条件跳转到程序内的 pc 下标（`target` 为目标指令位置）。 */
  | { readonly op: "jump"; readonly target: number }
  /** 弹出栈顶条件值；为假时跳转到目标 pc。 */
  | { readonly op: "branch-if-false"; readonly target: number }
  /** 两槽比较；比较结果为假时跳转到目标 pc。 */
  | {
      readonly op: "branch-cmp";
      readonly operator: LoopProgramBinaryOperator;
      readonly first: BindingId;
      readonly second: BindingId;
      readonly target: number;
    }
  /** 槽与常量比较；比较结果为假时跳转到目标 pc。 */
  | {
      readonly op: "branch-cmp-const";
      readonly operator: LoopProgramBinaryOperator;
      readonly slot: BindingId;
      readonly value: Constant;
      readonly target: number;
    }
  /** 槽位动态键属性读取：压入 `base[key]`。 */
  | {
      readonly op: "get-property-dynamic";
      readonly base: BindingId;
      readonly key: BindingId;
    }
  /** 索引元素累加：`target = target op base[index]`。 */
  | {
      readonly op: "accum-index-local";
      readonly target: BindingId;
      readonly base: BindingId;
      readonly index: BindingId;
      readonly operator: LoopProgramAccumOperator;
    }
  /** 栈顶对象常量键属性读取：弹出对象并压入 `obj[key]`。 */
  | { readonly op: "get-property-const"; readonly key: Constant }
  /** 槽位对象常量键属性读取：压入 `slot[key]`。 */
  | {
      readonly op: "get-property-local-const";
      readonly slot: BindingId;
      readonly key: Constant;
    }
  /** 常量左操作数槽位赋值：`slot(dst) = value op slot(src)`。 */
  | {
      readonly op: "binary-const-left-local";
      readonly dst: BindingId;
      readonly src: BindingId;
      readonly operator: LoopProgramBinaryOperator;
      readonly value: Constant;
    }
  /**
   * 右叶常量嵌套累加：`dst = dst outer (a p1 (b p2 value))`。
   *
   * 对应对象展开标量替换产生的临时槽写回累积形态；读 / 运算顺序与展开一致。
   */
  | {
      readonly op: "accum-nested-deep";
      readonly dst: BindingId;
      readonly a: BindingId;
      readonly b: BindingId;
      readonly p1: LoopProgramBinaryOperator;
      readonly p2: LoopProgramBinaryOperator;
      readonly value: Constant;
      readonly outer: LoopProgramBinaryOperator;
    }
  /**
   * 左右常量叶嵌套累加：`dst = dst outer ((leftValue p1 a) p2 value)`。
   *
   * 对应 `out += "item:" + i + ";"` 这类常量左叶 + 常量右叶的拼接累加。
   */
  | {
      readonly op: "accum-nested-left-const";
      readonly dst: BindingId;
      readonly a: BindingId;
      readonly p1: LoopProgramBinaryOperator;
      readonly leftValue: Constant;
      readonly p2: LoopProgramBinaryOperator;
      readonly value: Constant;
      readonly outer: LoopProgramBinaryOperator;
    }
  /** 槽位属性写入：`obj[key] = value`（动态键）。 */
  | {
      readonly op: "set-property-local";
      readonly obj: BindingId;
      readonly key: BindingId;
      readonly value: BindingId;
    }
  /** 常量键槽位属性写入：`obj[key] = value`（key 为编译期常量）。 */
  | {
      readonly op: "set-property-local-const";
      readonly obj: BindingId;
      readonly value: BindingId;
      readonly key: Constant;
    }
  /** 常量键值槽位属性写入：`obj[key] = value`（key / value 均为编译期常量）。 */
  | {
      readonly op: "set-property-const-local";
      readonly obj: BindingId;
      readonly key: Constant;
      readonly value: Constant;
    }
  /** 属性复合赋值（局部右操作数）：`result = obj[key] op source; obj[key] = result`。 */
  | {
      readonly op: "prop-accum-local";
      readonly obj: BindingId;
      readonly key: BindingId;
      readonly source: BindingId;
      readonly result: BindingId;
      readonly operator: LoopProgramAccumOperator;
    }
  /** 属性复合赋值（常量右操作数）：`result = obj[key] op value; obj[key] = result`。 */
  | {
      readonly op: "prop-accum-const-local";
      readonly obj: BindingId;
      readonly key: BindingId;
      readonly result: BindingId;
      readonly operator: LoopProgramAccumOperator;
      readonly value: Constant;
    };

/** 程序计划的循环条件比较符。 */
export type LoopPlanCompare =
  "<" | "<=" | ">" | ">=" | "===" | "!==" | "==" | "!=";

/** 程序计划的循环上界来源。 */
export type LoopPlanBound =
  | { readonly kind: "local"; readonly slot: BindingId }
  | { readonly kind: "const"; readonly value: Constant }
  | {
      readonly kind: "prop";
      readonly base: BindingId;
      readonly key: Constant;
    }
  | {
      /** 两级常量键属性链上界：`base[firstKey][secondKey]`（如 `o.arr.length`）。 */
      readonly kind: "prop-chain";
      readonly base: BindingId;
      readonly firstKey: Constant;
      readonly secondKey: Constant;
    };

export type LoopPlanInstruction =
  | {
      readonly op: "loop-plan";
      readonly kind: "program";
      readonly precheck: boolean;
      readonly index: BindingId;
      /** 隐式索引步进：1 / -1；0 表示索引由程序自身改写。 */
      readonly step: 1 | -1 | 0;
      readonly compare: LoopPlanCompare;
      readonly bound: LoopPlanBound;
      readonly program: readonly LoopProgramOp[];
    }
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
    }
  /**
   * 迭代器协议 for-of 累加计划：`for (const x of iterable) target += x`。
   *
   * 覆盖慢路径 `iterator-next-slow-branch`（调用缓存的 next + done/value 读取）
   * 与循环变量的 `init-binding` / `accum-local` 整段循环：每轮省去迭代步、
   * 写循环变量、累加与回边四次分发。next() / 结果对象校验 / done / value 读取的
   * 异常不触发 IteratorClose；循环体累加抛错时按 throw 完成调用 `return()` 并吞掉
   * 关闭错误，再抛出原异常，与展开的处理器形态一致。
   */
  | {
      readonly op: "loop-plan";
      readonly kind: "iterator-for-of";
      readonly precheck: false;
      readonly iterator: BindingId;
      readonly next: BindingId;
      readonly binding: BindingId;
      readonly target: BindingId;
    }
  /**
   * 数组 for-of 快路径的解构循环程序计划：外层按下标遍历数组，每轮把元素
   * 按简单数组模式 `[id1, id2, ...]` 解构到绑定槽，再执行循环体 mini 程序。
   * 解构仍按迭代器协议逐项取值并在未耗尽时关闭内层迭代器。
   */
  | {
      readonly op: "loop-plan";
      readonly kind: "array-for-of-destructure";
      readonly precheck: false;
      readonly arr: BindingId;
      readonly index: BindingId;
      readonly bindings: readonly BindingId[];
      readonly program: readonly LoopProgramOp[];
    }
  /**
   * 迭代器 for-of 慢路径的解构循环程序计划：外层调用缓存的 next 取值，
   * 每轮按简单数组模式解构并执行循环体 mini 程序；循环体或解构抛错时按
   * throw 完成关闭外层迭代器（吞掉关闭错误，保留原异常）。
   */
  | {
      readonly op: "loop-plan";
      readonly kind: "iterator-for-of-destructure";
      readonly precheck: false;
      readonly iterator: BindingId;
      readonly next: BindingId;
      readonly bindings: readonly BindingId[];
      readonly program: readonly LoopProgramOp[];
    }
  /**
   * 迭代器 for-of 快迭代器分支的解构循环程序计划：外层迭代器是内部快速
   * 数组迭代器，直接按下标逐轮取值，其余解构与循环体语义同上。
   */
  | {
      readonly op: "loop-plan";
      readonly kind: "iterator-fast-for-of-destructure";
      readonly precheck: false;
      readonly iterator: BindingId;
      readonly bindings: readonly BindingId[];
      readonly program: readonly LoopProgramOp[];
    }
  /**
   * 数组 for-of 快路径的表达式体程序计划：外层按下标遍历数组，每轮把元素
   * 写入循环变量绑定槽，再执行循环体 mini 程序（无解构，覆盖 `s += x*x`
   * 等任意纯表达式体）。
   */
  | {
      readonly op: "loop-plan";
      readonly kind: "array-for-of-program";
      readonly precheck: false;
      readonly arr: BindingId;
      readonly index: BindingId;
      readonly binding: BindingId;
      readonly program: readonly LoopProgramOp[];
    }
  /**
   * 迭代器 for-of 慢路径的表达式体程序计划：外层调用缓存 next 取值，每轮把
   * value 写入循环变量绑定槽并执行循环体 mini 程序，循环体抛错时按 throw
   * 关闭迭代器（吞掉关闭错误，保留原异常）。
   */
  | {
      readonly op: "loop-plan";
      readonly kind: "iterator-for-of-program";
      readonly precheck: false;
      readonly iterator: BindingId;
      readonly next: BindingId;
      readonly binding: BindingId;
      readonly program: readonly LoopProgramOp[];
    }
  /**
   * 迭代器 for-of 快迭代器分支的表达式体程序计划：内部快速数组迭代器直接
   * 按下标取值，写入循环变量绑定槽后执行循环体 mini 程序。
   */
  | {
      readonly op: "loop-plan";
      readonly kind: "iterator-fast-for-of-program";
      readonly precheck: false;
      readonly iterator: BindingId;
      readonly binding: BindingId;
      readonly program: readonly LoopProgramOp[];
    }
  /**
   * for-in 循环程序计划：外层按快照键数组扫描，每轮把当前键写入 key，
   * 再执行循环体 mini 程序。
   */
  | {
      readonly op: "loop-plan";
      readonly kind: "for-in";
      readonly precheck: false;
      readonly obj: BindingId;
      readonly keys: BindingId;
      readonly index: BindingId;
      readonly key: BindingId;
      readonly program: readonly LoopProgramOp[];
    };

/** 程序计划中按顺序读写到的绑定（含程序内部临时槽）。 */
export function loopProgramAccesses(program: readonly LoopProgramOp[]): {
  reads: BindingId[];
  writes: BindingId[];
} {
  const reads: BindingId[] = [];
  const writes: BindingId[] = [];
  for (const ins of program) {
    switch (ins.op) {
      case "load":
        reads.push(ins.slot);
        break;
      case "load2":
        reads.push(ins.first, ins.second);
        break;
      case "store":
        writes.push(ins.slot);
        break;
      case "accum-local":
        reads.push(ins.first, ins.second);
        writes.push(ins.first);
        break;
      case "accum-const":
        reads.push(ins.slot);
        writes.push(ins.slot);
        break;
      case "accum-mul-const":
        reads.push(ins.target, ins.first);
        writes.push(ins.target);
        break;
      case "inc":
        reads.push(ins.slot);
        writes.push(ins.slot);
        break;
      case "switch-accum":
        reads.push(ins.slot);
        writes.push(ins.slot);
        break;
      case "optional-get":
        reads.push(ins.source);
        writes.push(ins.target);
        break;
      case "nullish-select":
        reads.push(ins.slot);
        writes.push(ins.slot);
        break;
      case "assign":
        reads.push(ins.src);
        writes.push(ins.dst);
        break;
      case "binary-local":
        reads.push(ins.left, ins.right);
        writes.push(ins.dst);
        break;
      case "binary-const-local":
        reads.push(ins.src);
        writes.push(ins.dst);
        break;
      case "accum-nested":
        reads.push(ins.dst, ins.a, ins.b);
        writes.push(ins.dst);
        break;
      case "accum-nested-const":
        reads.push(ins.dst, ins.a);
        writes.push(ins.dst);
        break;
      case "accum-nested3":
        reads.push(ins.dst, ins.a, ins.b, ins.c);
        writes.push(ins.dst);
        break;
      case "branch-cmp":
        reads.push(ins.first, ins.second);
        break;
      case "binary-const-left-local":
        reads.push(ins.src);
        writes.push(ins.dst);
        break;
      case "accum-nested-deep":
        reads.push(ins.dst, ins.a, ins.b);
        writes.push(ins.dst);
        break;
      case "accum-nested-left-const":
        reads.push(ins.dst, ins.a);
        writes.push(ins.dst);
        break;
      case "set-property-local":
        reads.push(ins.obj, ins.key, ins.value);
        break;
      case "set-property-local-const":
        reads.push(ins.obj, ins.value);
        break;
      case "set-property-const-local":
        reads.push(ins.obj);
        break;
      case "prop-accum-local":
        reads.push(ins.obj, ins.key, ins.source, ins.result);
        writes.push(ins.result);
        break;
      case "prop-accum-const-local":
        reads.push(ins.obj, ins.key, ins.result);
        writes.push(ins.result);
        break;
      case "branch-cmp-const":
      case "get-property-local-const":
        reads.push(ins.slot);
        break;
      case "get-property-dynamic":
        reads.push(ins.base, ins.key);
        break;
      case "accum-index-local":
        reads.push(ins.target, ins.base, ins.index);
        writes.push(ins.target);
        break;
      default:
        break;
    }
  }
  return { reads, writes };
}

/** 计划内读取（含读改写）的绑定。 */
export function loopPlanReads(plan: LoopPlanInstruction): BindingId[] {
  switch (plan.kind) {
    case "program": {
      const reads = new Set<BindingId>();
      reads.add(plan.index);
      if (plan.bound.kind === "local") reads.add(plan.bound.slot);
      if (plan.bound.kind === "prop" || plan.bound.kind === "prop-chain") {
        reads.add(plan.bound.base);
      }
      for (const id of loopProgramAccesses(plan.program).reads) reads.add(id);
      return [...reads];
    }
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
    case "iterator-for-of":
      return [plan.iterator, plan.next, plan.binding, plan.target];
    case "array-for-of-destructure": {
      const reads = new Set<BindingId>([plan.arr, plan.index]);
      for (const id of plan.bindings) reads.add(id);
      for (const id of loopProgramAccesses(plan.program).reads) reads.add(id);
      return [...reads];
    }
    case "iterator-for-of-destructure": {
      const reads = new Set<BindingId>([plan.iterator, plan.next]);
      for (const id of plan.bindings) reads.add(id);
      for (const id of loopProgramAccesses(plan.program).reads) reads.add(id);
      return [...reads];
    }
    case "iterator-fast-for-of-destructure": {
      const reads = new Set<BindingId>([plan.iterator]);
      for (const id of plan.bindings) reads.add(id);
      for (const id of loopProgramAccesses(plan.program).reads) reads.add(id);
      return [...reads];
    }
    case "array-for-of-program": {
      const reads = new Set<BindingId>([plan.arr, plan.index, plan.binding]);
      for (const id of loopProgramAccesses(plan.program).reads) reads.add(id);
      return [...reads];
    }
    case "iterator-for-of-program": {
      const reads = new Set<BindingId>([
        plan.iterator,
        plan.next,
        plan.binding,
      ]);
      for (const id of loopProgramAccesses(plan.program).reads) reads.add(id);
      return [...reads];
    }
    case "iterator-fast-for-of-program": {
      const reads = new Set<BindingId>([plan.iterator, plan.binding]);
      for (const id of loopProgramAccesses(plan.program).reads) reads.add(id);
      return [...reads];
    }
    case "for-in": {
      const reads = new Set<BindingId>([plan.obj, plan.keys, plan.index]);
      for (const id of loopProgramAccesses(plan.program).reads) reads.add(id);
      return [...reads];
    }
  }
}

/** 计划内写入的绑定（累加目标与索引槽等）。 */
export function loopPlanWrites(plan: LoopPlanInstruction): BindingId[] {
  switch (plan.kind) {
    case "program": {
      const writes = new Set<BindingId>();
      if (plan.step !== 0) writes.add(plan.index);
      for (const id of loopProgramAccesses(plan.program).writes) writes.add(id);
      return [...writes];
    }
    case "accum-local":
    case "accum-local-const":
    case "accum-const":
    case "accum-local-arith":
    case "accum-local-mul-const":
    case "accum-index":
      return [plan.target, plan.index];
    case "array-for-of":
      return [plan.index, plan.binding, plan.target];
    case "iterator-for-of":
      return [plan.binding, plan.target];
    case "array-for-of-destructure": {
      const writes = new Set<BindingId>([plan.index]);
      for (const id of plan.bindings) writes.add(id);
      for (const id of loopProgramAccesses(plan.program).writes) writes.add(id);
      return [...writes];
    }
    case "iterator-for-of-destructure": {
      const writes = new Set<BindingId>();
      for (const id of plan.bindings) writes.add(id);
      for (const id of loopProgramAccesses(plan.program).writes) writes.add(id);
      return [...writes];
    }
    case "iterator-fast-for-of-destructure": {
      const writes = new Set<BindingId>();
      for (const id of plan.bindings) writes.add(id);
      for (const id of loopProgramAccesses(plan.program).writes) writes.add(id);
      return [...writes];
    }
    case "array-for-of-program": {
      const writes = new Set<BindingId>([plan.index, plan.binding]);
      for (const id of loopProgramAccesses(plan.program).writes) {
        writes.add(id);
      }
      return [...writes];
    }
    case "iterator-for-of-program": {
      const writes = new Set<BindingId>([plan.binding]);
      for (const id of loopProgramAccesses(plan.program).writes) {
        writes.add(id);
      }
      return [...writes];
    }
    case "iterator-fast-for-of-program": {
      const writes = new Set<BindingId>([plan.binding]);
      for (const id of loopProgramAccesses(plan.program).writes) {
        writes.add(id);
      }
      return [...writes];
    }
    case "for-in": {
      const writes = new Set<BindingId>([plan.index, plan.key]);
      for (const id of loopProgramAccesses(plan.program).writes) writes.add(id);
      return [...writes];
    }
  }
}

/** 重写程序计划内全部槽位（供循环计划重映射复用）。 */
function remapLoopProgram(
  program: readonly LoopProgramOp[],
  map: (binding: BindingId) => BindingId,
): readonly LoopProgramOp[] {
  return program.map((ins) => {
    switch (ins.op) {
      case "load":
      case "store":
        return { ...ins, slot: map(ins.slot) };
      case "load2":
        return { ...ins, first: map(ins.first), second: map(ins.second) };
      case "accum-local":
        return { ...ins, first: map(ins.first), second: map(ins.second) };
      case "accum-const":
      case "inc":
      case "switch-accum":
      case "nullish-select":
      case "branch-cmp-const":
      case "get-property-local-const":
        return { ...ins, slot: map(ins.slot) };
      case "accum-mul-const":
        return { ...ins, target: map(ins.target), first: map(ins.first) };
      case "optional-get":
        return { ...ins, source: map(ins.source), target: map(ins.target) };
      case "assign":
        return { ...ins, dst: map(ins.dst), src: map(ins.src) };
      case "binary-local":
        return {
          ...ins,
          dst: map(ins.dst),
          left: map(ins.left),
          right: map(ins.right),
        };
      case "binary-const-local":
        return { ...ins, dst: map(ins.dst), src: map(ins.src) };
      case "accum-nested":
        return { ...ins, dst: map(ins.dst), a: map(ins.a), b: map(ins.b) };
      case "accum-nested-const":
        return { ...ins, dst: map(ins.dst), a: map(ins.a) };
      case "accum-nested3":
        return {
          ...ins,
          dst: map(ins.dst),
          a: map(ins.a),
          b: map(ins.b),
          c: map(ins.c),
        };
      case "branch-cmp":
        return { ...ins, first: map(ins.first), second: map(ins.second) };
      case "get-property-dynamic":
        return { ...ins, base: map(ins.base), key: map(ins.key) };
      case "accum-index-local":
        return {
          ...ins,
          target: map(ins.target),
          base: map(ins.base),
          index: map(ins.index),
        };
      case "binary-const-left-local":
        return { ...ins, dst: map(ins.dst), src: map(ins.src) };
      case "accum-nested-deep":
        return {
          ...ins,
          dst: map(ins.dst),
          a: map(ins.a),
          b: map(ins.b),
        };
      case "accum-nested-left-const":
        return { ...ins, dst: map(ins.dst), a: map(ins.a) };
      case "set-property-local":
        return {
          ...ins,
          obj: map(ins.obj),
          key: map(ins.key),
          value: map(ins.value),
        };
      case "set-property-local-const":
        return {
          ...ins,
          obj: map(ins.obj),
          value: map(ins.value),
        };
      case "set-property-const-local":
        return { ...ins, obj: map(ins.obj) };
      case "prop-accum-local":
        return {
          ...ins,
          obj: map(ins.obj),
          key: map(ins.key),
          source: map(ins.source),
          result: map(ins.result),
        };
      case "prop-accum-const-local":
        return {
          ...ins,
          obj: map(ins.obj),
          key: map(ins.key),
          result: map(ins.result),
        };
      default:
        return ins;
    }
  });
}

/** 按绑定映射重写计划中的全部槽位（槽位复用与重定位共用）。 */
export function remapLoopPlan(
  plan: LoopPlanInstruction,
  map: (binding: BindingId) => BindingId,
): LoopPlanInstruction {
  switch (plan.kind) {
    case "program":
      return {
        ...plan,
        index: map(plan.index),
        bound:
          plan.bound.kind === "local"
            ? { kind: "local", slot: map(plan.bound.slot) }
            : plan.bound.kind === "prop" || plan.bound.kind === "prop-chain"
              ? { ...plan.bound, base: map(plan.bound.base) }
              : plan.bound,
        program: remapLoopProgram(plan.program, map),
      };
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
    case "iterator-for-of":
      return {
        ...plan,
        iterator: map(plan.iterator),
        next: map(plan.next),
        binding: map(plan.binding),
        target: map(plan.target),
      };
    case "array-for-of-destructure":
      return {
        ...plan,
        arr: map(plan.arr),
        index: map(plan.index),
        bindings: plan.bindings.map(map),
        program: remapLoopProgram(plan.program, map),
      };
    case "iterator-for-of-destructure":
      return {
        ...plan,
        iterator: map(plan.iterator),
        next: map(plan.next),
        bindings: plan.bindings.map(map),
        program: remapLoopProgram(plan.program, map),
      };
    case "iterator-fast-for-of-destructure":
      return {
        ...plan,
        iterator: map(plan.iterator),
        bindings: plan.bindings.map(map),
        program: remapLoopProgram(plan.program, map),
      };
    case "array-for-of-program":
      return {
        ...plan,
        arr: map(plan.arr),
        index: map(plan.index),
        binding: map(plan.binding),
        program: remapLoopProgram(plan.program, map),
      };
    case "iterator-for-of-program":
      return {
        ...plan,
        iterator: map(plan.iterator),
        next: map(plan.next),
        binding: map(plan.binding),
        program: remapLoopProgram(plan.program, map),
      };
    case "iterator-fast-for-of-program":
      return {
        ...plan,
        iterator: map(plan.iterator),
        binding: map(plan.binding),
        program: remapLoopProgram(plan.program, map),
      };
    case "for-in":
      return {
        ...plan,
        obj: map(plan.obj),
        keys: map(plan.keys),
        index: map(plan.index),
        key: map(plan.key),
        program: remapLoopProgram(plan.program, map),
      };
  }
}
