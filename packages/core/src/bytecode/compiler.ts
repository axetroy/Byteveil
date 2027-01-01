/**
 * 字节码编译器：把一组 {@link FunctionIR} 编译为单个 {@link BytecodeModule}。
 *
 * M4 起一个模块可包含多个函数（父函数 + 嵌套闭包），共享常量池与代码段。
 * 局部变量 BindingId 映射为“环境单元索引”，depth>0 的访问编译为 LOAD_UPVALUE /
 * STORE_UPVALUE，嵌套函数编译为 MAKE_CLOSURE。
 */

import type { BindingId } from "../analysis/binding.js";
import {
  TEMP_BINDING_BASE,
  type ArithAccumOperator,
  type BasicBlock,
  type BinaryOperator,
  type BlockId,
  type CompareOperator,
  type FunctionIR,
  type IRInstruction,
  type LoopPlanInstruction,
  type Terminator,
  type UnaryOperator,
} from "../ir/nodes.js";
import type { LoopProgramOp } from "../ir/loop-plan.js";
import {
  BytecodeBuilder,
  JumpTargetOverflowError,
  OperandOverflowError,
  constantKey,
} from "./builder.js";
import { matchBitwiseChain } from "./bitwise-chain.js";
import {
  LOOP_OP_ADD,
  LOOP_OP_DIV,
  LOOP_OP_MOD,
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
  MINI_OP_ACCUM_CONST,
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
  MINI_OP_INC,
  MINI_OP_LOAD,
  MINI_OP_LOAD2,
  MINI_OP_GET_PROPERTY,
  MINI_OP_GET_PROPERTY_CONST,
  MINI_OP_GET_PROPERTY_DYNAMIC,
  MINI_OP_GET_PROPERTY_LOCAL_CONST,
  MINI_OP_OPTIONAL_GET,
  MINI_OP_NULLISH_SELECT,
  MINI_OP_PUSH,
  MINI_OP_JUMP,
  MINI_OP_BRANCH_IF_FALSE,
  MINI_OP_BRANCH_CMP,
  MINI_OP_BRANCH_CMP_CONST,
  MINI_OP_ACCUM_INDEX_LOCAL,
  MINI_OP_RESOLVE_SPREAD,
  MINI_OP_STORE,
  MINI_OP_SWITCH_ACCUM,
  MINI_OP_UNARY,
  encodeLoopPlanConstant,
  loopCompareCode,
  miniBinaryCode,
  miniUnaryCode,
} from "./loop-plan.js";
import { lexicalGuardsRemovable } from "./lexical-guards.js";
import { instructionFunction } from "../ir/relocate.js";
import { OP, type Opcode } from "./isa.js";
import type {
  BytecodeModule,
  Constant,
  OperandWidth,
  TargetWidth,
} from "./container.js";

/** 比较运算符 → 融合后的「比较 + 为假短跳转」/「比较 + 为假长跳转」opcode。 */
const COMPARE_JUMP: Record<CompareOperator, readonly [Opcode, Opcode]> = {
  "<": [OP.CMP_LESS_THAN_LOCALS_SHORT, OP.CMP_LESS_THAN_LOCALS],
  ">": [OP.CMP_GREATER_THAN_LOCALS_SHORT, OP.CMP_GREATER_THAN_LOCALS],
  "<=": [OP.CMP_LESS_EQUAL_LOCALS_SHORT, OP.CMP_LESS_EQUAL_LOCALS],
  ">=": [OP.CMP_GREATER_EQUAL_LOCALS_SHORT, OP.CMP_GREATER_EQUAL_LOCALS],
  "===": [OP.CMP_STRICT_EQUAL_LOCALS_SHORT, OP.CMP_STRICT_EQUAL_LOCALS],
  "!==": [OP.CMP_STRICT_NOT_EQUAL_LOCALS_SHORT, OP.CMP_STRICT_NOT_EQUAL_LOCALS],
  "==": [OP.CMP_LOOSE_EQUAL_LOCALS_SHORT, OP.CMP_LOOSE_EQUAL_LOCALS],
  "!=": [OP.CMP_LOOSE_NOT_EQUAL_LOCALS_SHORT, OP.CMP_LOOSE_NOT_EQUAL_LOCALS],
};

/** 槽位-常量比较运算符 → 融合后「比较 + 为假跳转」的短 / 长 opcode 对。 */
const COMPARE_CONST_JUMP: Record<
  "<" | "<=" | ">" | ">=" | "===" | "!==" | "==" | "!=",
  readonly [Opcode, Opcode]
> = {
  "<": [OP.CMP_LESS_THAN_LOCAL_CONST_SHORT, OP.CMP_LESS_THAN_LOCAL_CONST],
  "<=": [OP.CMP_LESS_EQUAL_LOCAL_CONST_SHORT, OP.CMP_LESS_EQUAL_LOCAL_CONST],
  ">": [OP.CMP_GREATER_THAN_LOCAL_CONST_SHORT, OP.CMP_GREATER_THAN_LOCAL_CONST],
  ">=": [
    OP.CMP_GREATER_EQUAL_LOCAL_CONST_SHORT,
    OP.CMP_GREATER_EQUAL_LOCAL_CONST,
  ],
  "===": [
    OP.CMP_STRICT_EQUAL_LOCAL_CONST_SHORT,
    OP.CMP_STRICT_EQUAL_LOCAL_CONST,
  ],
  "!==": [
    OP.CMP_STRICT_NOT_EQUAL_LOCAL_CONST_SHORT,
    OP.CMP_STRICT_NOT_EQUAL_LOCAL_CONST,
  ],
  "==": [OP.CMP_LOOSE_EQUAL_LOCAL_CONST_SHORT, OP.CMP_LOOSE_EQUAL_LOCAL_CONST],
  "!=": [
    OP.CMP_LOOSE_NOT_EQUAL_LOCAL_CONST_SHORT,
    OP.CMP_LOOSE_NOT_EQUAL_LOCAL_CONST,
  ],
};

/** 判断二元运算符是否为可融合的比较运算符。 */
const COMPARE_OPERATOR_SET: ReadonlySet<string> = new Set([
  "<",
  ">",
  "<=",
  ">=",
  "===",
  "!==",
  "==",
  "!=",
] satisfies CompareOperator[]);

function isCompareBinary(
  operator: BinaryOperator,
): operator is CompareOperator {
  return COMPARE_OPERATOR_SET.has(operator);
}

/** 栈顶值-常量比较运算符 → 融合后「比较 + 为假跳转」的短 / 长 opcode 对。 */
const COMPARE_TOP_CONST_JUMP: Record<
  CompareOperator,
  readonly [Opcode, Opcode]
> = {
  "<": [OP.CMP_LESS_THAN_TOP_CONST_SHORT, OP.CMP_LESS_THAN_TOP_CONST],
  "<=": [OP.CMP_LESS_EQUAL_TOP_CONST_SHORT, OP.CMP_LESS_EQUAL_TOP_CONST],
  ">": [OP.CMP_GREATER_THAN_TOP_CONST_SHORT, OP.CMP_GREATER_THAN_TOP_CONST],
  ">=": [OP.CMP_GREATER_EQUAL_TOP_CONST_SHORT, OP.CMP_GREATER_EQUAL_TOP_CONST],
  "===": [OP.CMP_STRICT_EQUAL_TOP_CONST_SHORT, OP.CMP_STRICT_EQUAL_TOP_CONST],
  "!==": [
    OP.CMP_STRICT_NOT_EQUAL_TOP_CONST_SHORT,
    OP.CMP_STRICT_NOT_EQUAL_TOP_CONST,
  ],
  "==": [OP.CMP_LOOSE_EQUAL_TOP_CONST_SHORT, OP.CMP_LOOSE_EQUAL_TOP_CONST],
  "!=": [
    OP.CMP_LOOSE_NOT_EQUAL_TOP_CONST_SHORT,
    OP.CMP_LOOSE_NOT_EQUAL_TOP_CONST,
  ],
};

/** 比较运算符 → 值位置局部槽比较 opcode（栈 [] → [boolean]）。 */
const COMPARE_VALUES_OPCODE: Record<CompareOperator, Opcode> = {
  "<": OP.LESS_THAN_LOCALS,
  "<=": OP.LESS_EQUAL_LOCALS,
  ">": OP.GREATER_THAN_LOCALS,
  ">=": OP.GREATER_EQUAL_LOCALS,
  "===": OP.STRICT_EQUAL_LOCALS,
  "!==": OP.STRICT_NOT_EQUAL_LOCALS,
  "==": OP.LOOSE_EQUAL_LOCALS,
  "!=": OP.LOOSE_NOT_EQUAL_LOCALS,
};

/** 比较运算符 → 属性比较 + 为假跳转的「短 / 长」opcode 对。 */
const COMPARE_PROP_JUMP: Record<CompareOperator, readonly [Opcode, Opcode]> = {
  "<": [OP.CMP_LESS_THAN_LOCAL_PROP_SHORT, OP.CMP_LESS_THAN_LOCAL_PROP],
  ">": [OP.CMP_GREATER_THAN_LOCAL_PROP_SHORT, OP.CMP_GREATER_THAN_LOCAL_PROP],
  "<=": [OP.CMP_LESS_EQUAL_LOCAL_PROP_SHORT, OP.CMP_LESS_EQUAL_LOCAL_PROP],
  ">=": [
    OP.CMP_GREATER_EQUAL_LOCAL_PROP_SHORT,
    OP.CMP_GREATER_EQUAL_LOCAL_PROP,
  ],
  "===": [OP.CMP_STRICT_EQUAL_LOCAL_PROP_SHORT, OP.CMP_STRICT_EQUAL_LOCAL_PROP],
  "!==": [
    OP.CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT,
    OP.CMP_STRICT_NOT_EQUAL_LOCAL_PROP,
  ],
  "==": [OP.CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT, OP.CMP_LOOSE_EQUAL_LOCAL_PROP],
  "!=": [
    OP.CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT,
    OP.CMP_LOOSE_NOT_EQUAL_LOCAL_PROP,
  ],
};

/** 升序循环回边：`slot += 1` 后属性比较 + 为假跳转的「短 / 长」opcode 对。 */
const INC_COMPARE_PROP_JUMP: Record<
  CompareOperator,
  readonly [Opcode, Opcode]
> = {
  "<": [OP.INC_CMP_LESS_THAN_LOCAL_PROP_SHORT, OP.INC_CMP_LESS_THAN_LOCAL_PROP],
  "<=": [
    OP.INC_CMP_LESS_EQUAL_LOCAL_PROP_SHORT,
    OP.INC_CMP_LESS_EQUAL_LOCAL_PROP,
  ],
  ">": [
    OP.INC_CMP_GREATER_THAN_LOCAL_PROP_SHORT,
    OP.INC_CMP_GREATER_THAN_LOCAL_PROP,
  ],
  ">=": [
    OP.INC_CMP_GREATER_EQUAL_LOCAL_PROP_SHORT,
    OP.INC_CMP_GREATER_EQUAL_LOCAL_PROP,
  ],
  "===": [
    OP.INC_CMP_STRICT_EQUAL_LOCAL_PROP_SHORT,
    OP.INC_CMP_STRICT_EQUAL_LOCAL_PROP,
  ],
  "!==": [
    OP.INC_CMP_STRICT_NOT_EQUAL_LOCAL_PROP_SHORT,
    OP.INC_CMP_STRICT_NOT_EQUAL_LOCAL_PROP,
  ],
  "==": [
    OP.INC_CMP_LOOSE_EQUAL_LOCAL_PROP_SHORT,
    OP.INC_CMP_LOOSE_EQUAL_LOCAL_PROP,
  ],
  "!=": [
    OP.INC_CMP_LOOSE_NOT_EQUAL_LOCAL_PROP_SHORT,
    OP.INC_CMP_LOOSE_NOT_EQUAL_LOCAL_PROP,
  ],
};

/** 升序循环回边（本地比较）：`slot += 1` 后槽位比较 + 为假跳转的 opcode 对。 */
const INC_COMPARE_LOCALS_JUMP: Record<
  CompareOperator,
  readonly [Opcode, Opcode]
> = {
  "<": [OP.INC_CMP_LESS_THAN_LOCALS_SHORT, OP.INC_CMP_LESS_THAN_LOCALS],
  "<=": [OP.INC_CMP_LESS_EQUAL_LOCALS_SHORT, OP.INC_CMP_LESS_EQUAL_LOCALS],
  ">": [OP.INC_CMP_GREATER_THAN_LOCALS_SHORT, OP.INC_CMP_GREATER_THAN_LOCALS],
  ">=": [
    OP.INC_CMP_GREATER_EQUAL_LOCALS_SHORT,
    OP.INC_CMP_GREATER_EQUAL_LOCALS,
  ],
  "===": [OP.INC_CMP_STRICT_EQUAL_LOCALS_SHORT, OP.INC_CMP_STRICT_EQUAL_LOCALS],
  "!==": [
    OP.INC_CMP_STRICT_NOT_EQUAL_LOCALS_SHORT,
    OP.INC_CMP_STRICT_NOT_EQUAL_LOCALS,
  ],
  "==": [OP.INC_CMP_LOOSE_EQUAL_LOCALS_SHORT, OP.INC_CMP_LOOSE_EQUAL_LOCALS],
  "!=": [
    OP.INC_CMP_LOOSE_NOT_EQUAL_LOCALS_SHORT,
    OP.INC_CMP_LOOSE_NOT_EQUAL_LOCALS,
  ],
};

/** 位运算复合赋值 → 累加（读改写同槽）opcode。算术运算走 *LocalToAccAndStore。 */
type BitwiseAccumOperator = "&" | "|" | "^" | "<<" | ">>" | ">>>";

const ACCUM_OPCODE: Record<BitwiseAccumOperator, Opcode> = {
  "&": OP.BIT_AND_ACCUMULATE_LOCAL,
  "|": OP.BIT_OR_ACCUMULATE_LOCAL,
  "^": OP.BIT_XOR_ACCUMULATE_LOCAL,
  "<<": OP.SHIFT_LEFT_ACCUMULATE_LOCAL,
  ">>": OP.SHIFT_RIGHT_ACCUMULATE_LOCAL,
  ">>>": OP.SHIFT_RIGHT_UNSIGNED_ACCUMULATE_LOCAL,
};

/** 位运算常量复合赋值（右操作数为常量池项）→ opcode。 */
const ACCUM_CONST_OPCODE: Record<BitwiseAccumOperator, Opcode> = {
  "&": OP.BIT_AND_CONST_ACCUMULATE_LOCAL,
  "|": OP.BIT_OR_CONST_ACCUMULATE_LOCAL,
  "^": OP.BIT_XOR_CONST_ACCUMULATE_LOCAL,
  "<<": OP.SHIFT_LEFT_CONST_ACCUMULATE_LOCAL,
  ">>": OP.SHIFT_RIGHT_CONST_ACCUMULATE_LOCAL,
  ">>>": OP.SHIFT_RIGHT_UNSIGNED_CONST_ACCUMULATE_LOCAL,
};

/** 算术运算符 → 索引元素累加 opcode。 */
const ACCUM_INDEX_OPCODE: Record<ArithAccumOperator, Opcode> = {
  "+": OP.ADD_ACCUMULATE_LOCAL_INDEX,
  "-": OP.SUB_ACCUMULATE_LOCAL_INDEX,
  "*": OP.MUL_ACCUMULATE_LOCAL_INDEX,
  "/": OP.DIV_ACCUMULATE_LOCAL_INDEX,
  "%": OP.MOD_ACCUMULATE_LOCAL_INDEX,
};

/** 算术运算符 → 属性累加（语句位置 / 值位置）opcode。 */
const ACCUM_LOCAL_PROP_OPCODE: Record<ArithAccumOperator, Opcode> = {
  "+": OP.ADD_ACCUMULATE_LOCAL_PROP,
  "-": OP.SUB_ACCUMULATE_LOCAL_PROP,
  "*": OP.MUL_ACCUMULATE_LOCAL_PROP,
  "/": OP.DIV_ACCUMULATE_LOCAL_PROP,
  "%": OP.MOD_ACCUMULATE_LOCAL_PROP,
};
const ACCUM_LOCAL_PROP_PUSH_OPCODE: Record<ArithAccumOperator, Opcode> = {
  "+": OP.ADD_ACCUMULATE_LOCAL_PROP_PUSH,
  "-": OP.SUB_ACCUMULATE_LOCAL_PROP_PUSH,
  "*": OP.MUL_ACCUMULATE_LOCAL_PROP_PUSH,
  "/": OP.DIV_ACCUMULATE_LOCAL_PROP_PUSH,
  "%": OP.MOD_ACCUMULATE_LOCAL_PROP_PUSH,
};

/** 算术运算符 → 属性索引链累加（语句位置 / 值位置）opcode。 */
const ACCUM_LOCAL_PROP_INDEX_OPCODE: Record<ArithAccumOperator, Opcode> = {
  "+": OP.ADD_ACCUMULATE_LOCAL_PROP_INDEX,
  "-": OP.SUB_ACCUMULATE_LOCAL_PROP_INDEX,
  "*": OP.MUL_ACCUMULATE_LOCAL_PROP_INDEX,
  "/": OP.DIV_ACCUMULATE_LOCAL_PROP_INDEX,
  "%": OP.MOD_ACCUMULATE_LOCAL_PROP_INDEX,
};
const ACCUM_LOCAL_PROP_INDEX_PUSH_OPCODE: Record<ArithAccumOperator, Opcode> = {
  "+": OP.ADD_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  "-": OP.SUB_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  "*": OP.MUL_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  "/": OP.DIV_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  "%": OP.MOD_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
};

/** 算术运算符 → 双重索引累加（语句位置 / 值位置）opcode。 */
const ACCUM_LOCAL_DOUBLE_INDEX_OPCODE: Record<ArithAccumOperator, Opcode> = {
  "+": OP.ADD_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  "-": OP.SUB_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  "*": OP.MUL_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  "/": OP.DIV_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  "%": OP.MOD_ACCUMULATE_LOCAL_DOUBLE_INDEX,
};
const ACCUM_LOCAL_DOUBLE_INDEX_PUSH_OPCODE: Record<ArithAccumOperator, Opcode> =
  {
    "+": OP.ADD_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
    "-": OP.SUB_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
    "*": OP.MUL_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
    "/": OP.DIV_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
    "%": OP.MOD_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
  };

/** 判断运算符是否属于可融合的算术复合赋值。 */
function isArithAccumOperator(
  operator: BinaryOperator,
): operator is ArithAccumOperator {
  return (
    operator === "+" ||
    operator === "-" ||
    operator === "*" ||
    operator === "/" ||
    operator === "%"
  );
}

/** 算术运算符 → 常量累加循环步的「短 / 长」opcode 对。 */
const ACCUM_CONST_LOOP_JUMP: Record<
  ArithAccumOperator,
  readonly [Opcode, Opcode]
> = {
  "+": [OP.ACCUM_ADD_CONST_LOOP_STEP_SHORT, OP.ACCUM_ADD_CONST_LOOP_STEP],
  "-": [OP.ACCUM_SUB_CONST_LOOP_STEP_SHORT, OP.ACCUM_SUB_CONST_LOOP_STEP],
  "*": [OP.ACCUM_MUL_CONST_LOOP_STEP_SHORT, OP.ACCUM_MUL_CONST_LOOP_STEP],
  "/": [OP.ACCUM_DIV_CONST_LOOP_STEP_SHORT, OP.ACCUM_DIV_CONST_LOOP_STEP],
  "%": [OP.ACCUM_MOD_CONST_LOOP_STEP_SHORT, OP.ACCUM_MOD_CONST_LOOP_STEP],
};

/** 非加法本地算术循环步的「短 / 长」opcode 对（`+` 走 ACCUM_LOCAL_LOOP_STEP）。 */
const ACCUM_LOCAL_ARITH_LOOP_JUMP: Record<
  "-" | "*" | "/" | "%",
  readonly [Opcode, Opcode]
> = {
  "-": [OP.ACCUM_SUB_LOCAL_LOOP_STEP_SHORT, OP.ACCUM_SUB_LOCAL_LOOP_STEP],
  "*": [
    OP.ACCUM_MULTIPLY_LOCAL_LOOP_STEP_SHORT,
    OP.ACCUM_MULTIPLY_LOCAL_LOOP_STEP,
  ],
  "/": [OP.ACCUM_DIV_LOCAL_LOOP_STEP_SHORT, OP.ACCUM_DIV_LOCAL_LOOP_STEP],
  "%": [OP.ACCUM_MOD_LOCAL_LOOP_STEP_SHORT, OP.ACCUM_MOD_LOCAL_LOOP_STEP],
};

/** 算术运算符 → 槽位属性复合赋值（局部右操作数）opcode。 */
const PROP_ACCUM_LOCAL_OPCODE: Record<ArithAccumOperator, Opcode> = {
  "+": OP.PROP_ACCUM_ADD_LOCAL,
  "-": OP.PROP_ACCUM_SUB_LOCAL,
  "*": OP.PROP_ACCUM_MUL_LOCAL,
  "/": OP.PROP_ACCUM_DIV_LOCAL,
  "%": OP.PROP_ACCUM_MOD_LOCAL,
};

/** 算术运算符 → 槽位属性复合赋值（常量右操作数）opcode。 */
const PROP_ACCUM_CONST_LOCAL_OPCODE: Record<ArithAccumOperator, Opcode> = {
  "+": OP.PROP_ACCUM_ADD_CONST_LOCAL,
  "-": OP.PROP_ACCUM_SUB_CONST_LOCAL,
  "*": OP.PROP_ACCUM_MUL_CONST_LOCAL,
  "/": OP.PROP_ACCUM_DIV_CONST_LOCAL,
  "%": OP.PROP_ACCUM_MOD_CONST_LOCAL,
};

/**
 * 计算绑定保护静态化标志（P0 阶段 A）。
 *
 * 编译期已经知道函数体内是否存在会置位 Cell 保护标志的指令：
 * - mark-const / init-fn-name（以及复制旧 Cell 标志的 refresh-binding）是
 *   constant / fnNameBinding 标记的唯一来源，全部不存在时写路径可跳过这两项检查；
 * - mark-tdz 是 tdz / 未初始化状态的来源；异步 / 生成器 / 派生构造器的帧可能
 *   从 bodyOffset 开始执行（跳过 prologue）或依赖隐藏绑定状态，保守排除。
 */
function computeGuardFlags(
  ir: FunctionIR,
  nestedAccessesProtected = true,
): number {
  let hasConstMark = false;
  let hasTdzMark = false;
  for (const block of ir.blocks) {
    for (const instruction of block.instructions) {
      switch (instruction.op) {
        case "mark-const":
        case "init-fn-name":
          hasConstMark = true;
          hasTdzMark = true;
          break;
        case "mark-tdz":
          hasTdzMark = true;
          break;
        case "refresh-binding":
          hasConstMark = true;
          hasTdzMark = true;
          break;
        default:
          break;
      }
    }
  }
  let flags = 0;
  if (!hasConstMark) flags |= 256;
  if (!hasTdzMark && !ir.async && !ir.generator && !ir.derived) flags |= 512;
  // 带 let / const 的函数若能用 must-initialized 分析证明保护检查不可达，
  // 同样视为无保护函数，从而进入 PLAIN 指令与平坦帧路径。
  if (
    (flags & 768) !== 768 &&
    !ir.async &&
    !ir.generator &&
    !ir.derived &&
    lexicalGuardsRemovable(ir, nestedAccessesProtected)
  ) {
    flags |= 768;
  }
  return flags;
}

/**
 * 计算每个函数「自身或其任意嵌套后代是否捕获外层绑定」。
 *
 * 三级嵌套 `f → g → h` 中，即便 g 自身不捕获，h 仍可能经 g 的环境链读取 f 的
 * 槽位。因此必须递归整个 make-closure 子树；全为无捕获时，本帧环境永不会被
 * 闭包解引用，可额外置位 2048 参与平坦帧 / 无保护路径（128 语义保持不变）。
 */
function computeSubtreeCapturesOuter(irs: FunctionIR[]): boolean[] {
  const children: number[][] = irs.map(() => []);
  for (let fi = 0; fi < irs.length; fi++) {
    for (const block of irs[fi]!.blocks) {
      for (const instruction of block.instructions) {
        // 不只 make-closure：类方法 / 访问器 / 类构造器也引用嵌套函数。
        const ref = instructionFunction(instruction);
        if (ref !== undefined) children[fi]!.push(ref.id);
      }
    }
  }
  const memo = new Map<number, boolean>();
  const accessesOuter = (ir: FunctionIR | undefined): boolean => {
    if (ir === undefined) return false;
    for (const block of ir.blocks) {
      for (const instruction of block.instructions) {
        if (
          instruction.op === "load-up" ||
          instruction.op === "store-up" ||
          instruction.op === "accum-up-local" ||
          instruction.op === "accum-up-up"
        ) {
          return true;
        }
      }
    }
    return false;
  };
  const visit = (fi: number): boolean => {
    const cached = memo.get(fi);
    if (cached !== undefined) return cached;
    memo.set(fi, false);
    // capturesOuter 依赖引用分析；写上值等形态可能不在引用表里，再扫一遍指令兜底。
    let captures = irs[fi]?.capturesOuter === true || accessesOuter(irs[fi]);
    if (!captures) {
      for (const child of children[fi] ?? []) {
        if (visit(child)) {
          captures = true;
          break;
        }
      }
    }
    memo.set(fi, captures);
    return captures;
  };
  return irs.map((_, fi) => visit(fi));
}

/**
 * 计算每个函数的嵌套后代是否可能访问本函数声明的受保护绑定（let / const）。
 *
 * 后代通过 upvalue 指令按 BindingId 引用外层槽位；只要某个受保护绑定出现在任意
 * 后代（含多级嵌套）的 upvalue 访问里，就不能去掉该绑定的运行时保护检查。
 * 仅捕获参数 / var 等非受保护绑定的闭包不影响本函数的保护检查证明。
 */
function computeNestedProtectedAccess(irs: FunctionIR[]): boolean[] {
  const children: number[][] = irs.map(() => []);
  const ownUpvalueBindings: Set<BindingId>[] = irs.map(
    () => new Set<BindingId>(),
  );
  const protectedBindings: Set<BindingId>[] = irs.map(() => new Set());
  for (let fi = 0; fi < irs.length; fi++) {
    for (const block of irs[fi]!.blocks) {
      for (const instruction of block.instructions) {
        const ref = instructionFunction(instruction);
        if (ref !== undefined) children[fi]!.push(ref.id);
        switch (instruction.op) {
          case "load-up":
          case "store-up":
          case "accum-up-local":
            ownUpvalueBindings[fi]!.add(instruction.binding);
            break;
          case "accum-up-up":
            // 融合形态的两个上值绑定都可能指向外层受保护槽位。
            ownUpvalueBindings[fi]!.add(instruction.binding);
            ownUpvalueBindings[fi]!.add(instruction.source);
            break;
          case "mark-tdz":
          case "mark-const":
            protectedBindings[fi]!.add(instruction.binding);
            break;
          default:
            break;
        }
      }
    }
  }
  // desc(fi)：fi 的所有后代各自直接访问的 upvalue 绑定并集。
  const memo = new Map<number, Set<BindingId>>();
  const descendants = (fi: number): Set<BindingId> => {
    const cached = memo.get(fi);
    if (cached !== undefined) return cached;
    const result = new Set<BindingId>();
    memo.set(fi, result);
    for (const child of children[fi] ?? []) {
      const childIR = irs[child];
      if (childIR === undefined) continue;
      for (const binding of ownUpvalueBindings[child] ?? []) {
        result.add(binding);
      }
      for (const binding of descendants(child)) result.add(binding);
    }
    return result;
  };
  return irs.map((_, fi) => {
    const protectedIds = protectedBindings[fi]!;
    if (protectedIds.size === 0) return false;
    const accessed = descendants(fi);
    for (const binding of protectedIds) {
      if (accessed.has(binding)) return true;
    }
    return false;
  });
}

function buildSlotOf(ir: FunctionIR): Map<BindingId, number> {
  const slotOf = new Map<BindingId, number>();
  [...ir.params, ...ir.locals].forEach((binding, index) =>
    slotOf.set(binding, index),
  );
  return slotOf;
}

function blockLabel(id: number): string {
  return `B${id}`;
}

/**
 * 属性 / 属性索引链累加融合：
 * - `load-local2 t obj; get-property-const k; binary op; store-local t`
 *   → `*_ACCUMULATE_LOCAL_PROP`
 * - `load-local2 t obj; get-property-const k; load-local i; get-property;
 *   binary op; store-local t` → `*_ACCUMULATE_LOCAL_PROP_INDEX`
 * - `load-local2 t obj; load-local i; get-property; load-local j; get-property;
 *   binary op; store-local t` → `*_ACCUMULATE_LOCAL_DOUBLE_INDEX`
 *
 * `binary` 后若是 `dup; store-local t`（值位置赋值表达式），改用带 `_PUSH`
 * 后缀的形态：写回后把结果压栈，与展开的 dup 语义一致。
 */
interface AccumFusionMatch {
  readonly consumed: number;
  emit(builder: BytecodeBuilder, slotOf: Map<BindingId, number>): void;
}

function matchAccumTail(
  instructions: readonly IRInstruction[],
  start: number,
  target: BindingId,
): { readonly consumed: number; readonly push: boolean } | undefined {
  const tail = instructions[start];
  if (tail?.op === "store-local" && tail.binding === target) {
    return { consumed: 1, push: false };
  }
  if (tail?.op === "dup") {
    const store = instructions[start + 1];
    if (store?.op === "store-local" && store.binding === target) {
      return { consumed: 2, push: true };
    }
  }
  return undefined;
}

function matchAccumFusion(
  instructions: readonly IRInstruction[],
  start: number,
): AccumFusionMatch | undefined {
  const load = instructions[start];
  if (load?.op !== "load-local2") return undefined;
  const target = load.first;
  const base = load.second;
  const second = instructions[start + 1];
  if (second === undefined) return undefined;

  // 形态 1：`target op= base[key]`。
  if (second.op === "get-property-const") {
    const binary = instructions[start + 2];
    if (binary?.op === "binary" && isArithAccumOperator(binary.operator)) {
      const tail = matchAccumTail(instructions, start + 3, target);
      if (tail !== undefined) {
        const operator = binary.operator;
        const key = second.key;
        return {
          consumed: 3 + tail.consumed,
          emit(builder, slotOf) {
            const opcode = tail.push
              ? ACCUM_LOCAL_PROP_PUSH_OPCODE[operator]
              : ACCUM_LOCAL_PROP_OPCODE[operator];
            builder.accumLocalProp(
              opcode,
              requireSlot(slotOf, target),
              requireSlot(slotOf, base),
              builder.addConstant(key),
            );
          },
        };
      }
    }
    // 形态 2：`target op= base[key][index]`。
    const indexLoad = instructions[start + 2];
    const getProp = instructions[start + 3];
    const binary2 = instructions[start + 4];
    if (
      indexLoad?.op === "load-local" &&
      getProp?.op === "get-property" &&
      binary2?.op === "binary" &&
      isArithAccumOperator(binary2.operator)
    ) {
      const tail = matchAccumTail(instructions, start + 5, target);
      if (tail !== undefined) {
        const operator = binary2.operator;
        const index = indexLoad.binding;
        const key = second.key;
        return {
          consumed: 5 + tail.consumed,
          emit(builder, slotOf) {
            const opcode = tail.push
              ? ACCUM_LOCAL_PROP_INDEX_PUSH_OPCODE[operator]
              : ACCUM_LOCAL_PROP_INDEX_OPCODE[operator];
            builder.accumLocalPropIndex(
              opcode,
              requireSlot(slotOf, target),
              requireSlot(slotOf, base),
              requireSlot(slotOf, index),
              builder.addConstant(key),
            );
          },
        };
      }
    }
  }

  // 形态 3：`target op= base[i][j]`。
  if (second.op === "load-local") {
    const getProp1 = instructions[start + 2];
    const indexLoad2 = instructions[start + 3];
    const getProp2 = instructions[start + 4];
    const binary = instructions[start + 5];
    if (
      getProp1?.op === "get-property" &&
      indexLoad2?.op === "load-local" &&
      getProp2?.op === "get-property" &&
      binary?.op === "binary" &&
      isArithAccumOperator(binary.operator)
    ) {
      const tail = matchAccumTail(instructions, start + 6, target);
      if (tail !== undefined) {
        const operator = binary.operator;
        const firstIndex = second.binding;
        const secondIndex = indexLoad2.binding;
        return {
          consumed: 6 + tail.consumed,
          emit(builder, slotOf) {
            const opcode = tail.push
              ? ACCUM_LOCAL_DOUBLE_INDEX_PUSH_OPCODE[operator]
              : ACCUM_LOCAL_DOUBLE_INDEX_OPCODE[operator];
            builder.accumLocalDoubleIndex(
              opcode,
              requireSlot(slotOf, target),
              requireSlot(slotOf, base),
              requireSlot(slotOf, firstIndex),
              requireSlot(slotOf, secondIndex),
            );
          },
        };
      }
    }
  }

  return undefined;
}

/** 把一个或多个函数的 IR 编译进同一个模块。 */
export function compileFunctionIRs(
  irs: FunctionIR[],
  slotMap?: Map<BindingId, number>,
  directRootFids?: ReadonlySet<number>,
): BytecodeModule {
  const emitModule = (
    targetWidth: TargetWidth,
    operandWidth: OperandWidth,
  ): BytecodeModule => {
    const builder = new BytecodeBuilder(targetWidth, operandWidth);

    const subtreeCapturesOuter = computeSubtreeCapturesOuter(irs);
    const nestedProtectedAccess = computeNestedProtectedAccess(irs);
    // 与 Runtime 构造函数注册 nameToFunc 的条件保持一致：只有「有名字且不是
    // 命名函数表达式」的模块入口函数，其名字才会被全局解析优先映射到入口句柄。
    const rootIR = irs[0];
    const entryGlobalName =
      rootIR !== undefined && rootIR.name !== undefined && !rootIR.nfe
        ? rootIR.name
        : undefined;
    for (let fii = 0; fii < irs.length; fii++) {
      const ir = irs[fii]!;
      const nestedCapturesOuter = subtreeCapturesOuter[fii]!;
      // 槽位 = 绑定在 [params, ...locals] 中的下标（分析器按此顺序分配 slot）。
      const slotOf = slotMap ?? buildSlotOf(ir);
      const guardFlags = computeGuardFlags(ir, nestedProtectedAccess[fii]!);
      // 已证明 constFree + tdzFree 时槽位读写走 PLAIN 变体、不读保护标志，
      // mark-const / mark-tdz 只剩纯状态写入，编译期直接不发射。
      const skipGuardMarks = (guardFlags & 768) === 768;

      builder.beginFunction({
        name: ir.name,
        paramCount: ir.params.length,
        length: ir.length,
        localCount: ir.params.length + ir.locals.length,
        flags:
          (ir.async ? 1 : 0) |
          (ir.strict ? 2 : 0) |
          (ir.generator ? 4 : 0) |
          (ir.arrow ? 8 : 0) |
          (ir.derived ? 16 : 0) |
          (ir.nfe ? 32 : 0) |
          (ir.mappedArguments ? 64 : 0) |
          // 128：本函数体内创建了嵌套函数，环境可能被闭包持有（见
          // FunctionIR.hasNestedFunction 与 DESIGN §11.2.10）。
          (ir.hasNestedFunction ? 128 : 0) |
          // 8192：arguments 只做属性读取，运行时可用轻量等价对象。
          (ir.argumentsReadOnly ? 8192 : 0) |
          // 2048：本函数及全部嵌套后代均不捕获外层绑定，环境不会被闭包解引用，
          // 允许在 128 置位时仍参与平坦帧 / 无保护路径。
          (!nestedCapturesOuter ? 2048 : 0) |
          // 256 / 512：绑定保护检查静态化标志（见 computeGuardFlags）。
          guardFlags |
          // 4096：模块顶层函数声明根且其名字绑定已由调用方证明不会被宿主改写；
          // 运行时把该名字直接注册到 nameToFunc，跳过后桥接包装器的调用往返。
          (directRootFids?.has(fii) ? 4096 : 0),
        // 构造器帧的返回要走 constructResult / derived 分支，不能用简化版
        // RETURN_CONST / RETURN_LOCAL。
        suppressReturnFusion: ir.isClassConstructor === true,
      });

      const offsets = new Map<BlockId, { start: number; end: number }>();
      // 异常处理器的入口块不能被正常流程“落入”，fall-through 优化需避开它们。
      const handlerIds = new Set<BlockId>();
      for (const b of ir.blocks) {
        if (b.handler !== undefined) handlerIds.add(b.handler);
      }
      for (let bi = 0; bi < ir.blocks.length; bi++) {
        const block = ir.blocks[bi]!;
        const start = builder.currentFunctionLength;
        builder.label(blockLabel(block.id));
        const instructions = block.instructions;
        const selfCalls = findSelfCalls(instructions, entryGlobalName);
        // 无条件跳转到紧邻的下一个块时可直接落下（fall-through），省去跳转指令。
        const next = ir.blocks[bi + 1];
        const nextId = next?.id;
        const branchFusion = matchBranchFusion(instructions, block.terminator);
        const incBranchFusion = matchIncBranchFusion(block, ir.blocks);
        let branchFusionEmitted = false;
        let incBranchFusionEmitted = false;
        for (let ii = 0; ii < instructions.length;) {
          if (branchFusion !== undefined && ii === branchFusion.start) {
            branchFusion.emit(builder, slotOf, nextId);
            branchFusionEmitted = true;
            ii = instructions.length;
            break;
          }
          if (incBranchFusion !== undefined && ii === incBranchFusion.start) {
            incBranchFusion.emit(builder, slotOf);
            incBranchFusionEmitted = true;
            ii = instructions.length;
            break;
          }
          const instruction = instructions[ii]!;
          // 属性 / 索引链累加融合（`s += o.x` / `s += o.arr[i]` / `s += m[i][j]`）：
          // 整段读改写合成一条超级指令，值位置（`dup; store-local`）使用 `_PUSH` 形态。
          if (instruction.op === "load-local2") {
            const accum = matchAccumFusion(instructions, ii);
            if (accum !== undefined) {
              accum.emit(builder, slotOf);
              ii += accum.consumed;
              continue;
            }
          }
          // `dup; get-property-const key`（方法调用 / 复制接收者后读属性）融合：
          // 一条指令完成「保留接收者 + 读常量键属性」。
          if (instruction.op === "dup") {
            const nextIns = instructions[ii + 1];
            if (nextIns?.op === "get-property-const") {
              const callIns = instructions[ii + 2];
              if (
                callIns?.op === "call" &&
                callIns.argc === 0 &&
                callIns.undefThis !== true
              ) {
                builder.callMethodConst(nextIns.key);
                ii += 3;
                continue;
              }
              builder.dupGetPropConst(nextIns.key);
              ii += 2;
              continue;
            }
          }
          // 属性链两级读取融合：把相邻的两次常量键属性读取合并成一条超级指令，
          // 中间属性值不落栈、少一次分发。仅当两次读取都在同一基本块内且未被
          // 其它融合消费时生效。
          if (
            instruction.op === "get-property-local-const" ||
            instruction.op === "get-property-local-dynamic" ||
            instruction.op === "get-property-const"
          ) {
            const nextIns = instructions[ii + 1];
            if (nextIns?.op === "get-property-const") {
              if (instruction.op === "get-property-local-const") {
                builder.getPropLocalConstChain(
                  requireSlot(slotOf, instruction.binding),
                  builder.addConstant(instruction.key),
                  builder.addConstant(nextIns.key),
                );
                ii += 2;
                continue;
              }
              if (instruction.op === "get-property-local-dynamic") {
                builder.getPropLocalDynamicConst(
                  requireSlot(slotOf, instruction.target),
                  requireSlot(slotOf, instruction.key),
                  builder.addConstant(nextIns.key),
                );
                ii += 2;
                continue;
              }
              builder.getPropConstChain(
                builder.addConstant(instruction.key),
                builder.addConstant(nextIns.key),
              );
              ii += 2;
              continue;
            }
            // 属性链 + 索引读取融合：`get-property-* ; load-local index; get-property`
            // 覆盖 `block.next[target]`、`block.effects[i]`、`m[i][j]` 等固定形状。
            const indexIns = nextIns;
            const readIns = instructions[ii + 2];
            if (
              indexIns?.op === "load-local" &&
              readIns?.op === "get-property"
            ) {
              if (instruction.op === "get-property-local-const") {
                builder.getPropLocalConstIndex(
                  requireSlot(slotOf, instruction.binding),
                  requireSlot(slotOf, indexIns.binding),
                  builder.addConstant(instruction.key),
                );
                ii += 3;
                continue;
              }
              if (instruction.op === "get-property-local-dynamic") {
                builder.getPropLocalDynamicIndex(
                  requireSlot(slotOf, instruction.target),
                  requireSlot(slotOf, instruction.key),
                  requireSlot(slotOf, indexIns.binding),
                );
                ii += 3;
                continue;
              }
              builder.getPropConstIndex(
                requireSlot(slotOf, indexIns.binding),
                builder.addConstant(instruction.key),
              );
              ii += 3;
              continue;
            }
          }
          // 索引链读取融合：`load-local2 base keyBase; load-local keyIndex;
          // get-property; get-property` → `base[keyBase[keyIndex]]`。
          if (instruction.op === "load-local2") {
            const nextIns = instructions[ii + 1];
            const getIns = instructions[ii + 3];
            if (
              nextIns?.op === "load-local" &&
              instructions[ii + 2]?.op === "get-property" &&
              getIns?.op === "get-property"
            ) {
              builder.getPropLocalIndexChain(
                requireSlot(slotOf, instruction.first),
                requireSlot(slotOf, instruction.second),
                requireSlot(slotOf, nextIns.binding),
              );
              ii += 4;
              continue;
            }
          }
          // 值位置局部比较融合：`load-local2 a b; binary 比较` → 单条
          // `*_LOCALS` 指令，读取两槽并压入布尔结果，省去一次装载分发。
          if (instruction.op === "load-local2") {
            const nextIns = instructions[ii + 1];
            if (nextIns?.op === "binary" && isCompareBinary(nextIns.operator)) {
              builder.cmpValuesLocal(
                COMPARE_VALUES_OPCODE[nextIns.operator],
                requireSlot(slotOf, instruction.first),
                requireSlot(slotOf, instruction.second),
              );
              ii += 2;
              continue;
            }
          }
          // 解构单步 + 声明初始化融合：`iterator-step-value; init-binding` 合成
          // 一条指令，把取出的值直接写入绑定槽，省去压栈与随后的初始化分发。
          if (instruction.op === "iterator-step-value") {
            const nextIns = instructions[ii + 1];
            if (nextIns?.op === "init-binding") {
              builder.iteratorStepBinding(
                requireSlot(slotOf, instruction.iterator),
                requireSlot(slotOf, instruction.done),
                requireSlot(slotOf, nextIns.binding),
              );
              ii += 2;
              continue;
            }
          }
          // 自递归调用融合：`load-global f; load-local n; binary-const - k; call`
          // 合成一条 `CALL_SELF_LOCAL_SUB_CONST`，省去加载句柄、取槽、减法与调用
          // 三次中间分发。必须先确认 call 已被 findSelfCalls 标记为入口自调用。
          const selfCall = matchSelfCallSubConst(
            instructions,
            ii,
            entryGlobalName,
            selfCalls,
          );
          if (selfCall !== undefined) {
            builder.callSelfLocalSubConst(
              requireSlot(slotOf, selfCall.slot),
              builder.addConstant(selfCall.value),
            );
            ii += 4;
            continue;
          }
          // prologue-end：生成器函数标记，记录 bodyOffset；同时发射 PAUSE
          // 让运行时在 body 起点停住（创建生成器对象时只跑 prologue）。
          if (instruction.op === "prologue-end") {
            if (ir.generator) {
              builder.pause();
              builder.setBodyOffset(builder.currentFunctionLength);
            }
            ii++;
            continue;
          }
          // 位运算链：把连续的位运算语句合成一条 BITWISE_CHAIN，编译期把
          // 操作顺序 / 常量 / 槽位编排进计划，运行时一次分发完成整段计算。
          const chain = matchBitwiseChain(
            instructions,
            ii,
            (binding) => requireSlot(slotOf, binding),
            (value) => builder.addConstant(value),
          );
          if (chain !== undefined) {
            builder.bitwiseChain(builder.addConstant(chain.plan));
            ii += chain.consumed;
            continue;
          }
          emitInstruction(
            builder,
            instruction,
            slotOf,
            entryGlobalName,
            selfCalls.get(ii),
            skipGuardMarks,
          );
          ii++;
        }
        const effectiveTerminator = incBranchFusionEmitted
          ? incBranchFusion!.terminator
          : block.terminator;
        const fallThrough =
          effectiveTerminator.op === "jump" &&
          next !== undefined &&
          effectiveTerminator.target === next.id &&
          !handlerIds.has(next.id);
        if (!branchFusionEmitted && !fallThrough) {
          emitTerminator(builder, effectiveTerminator, nextId);
        }
        offsets.set(block.id, { start, end: builder.currentFunctionLength });
      }

      // 为带处理器的块生成异常表项。
      for (const block of ir.blocks) {
        if (block.handler === undefined) continue;
        const region = offsets.get(block.id);
        const handler = offsets.get(block.handler);
        if (region && handler) {
          builder.addException(
            region.start,
            region.end,
            handler.start,
            block.handlerKind ?? "catch",
          );
          // try 同时有 catch 与 finally 时，额外登记一条只接完成信号的
          // 清理入口；普通异常仍优先走上面的 catch（表项顺序即优先级）。
          if (block.finallyHandler !== undefined) {
            const cleanup = offsets.get(block.finallyHandler);
            if (cleanup)
              builder.addException(
                region.start,
                region.end,
                cleanup.start,
                "finally",
              );
          }
        }
      }

      builder.endFunction();
    }

    return builder.build();
  };

  // 优先使用最紧凑的操作数 / 跳转位宽（更小）；任一操作数超出 u8 或代码段超出
  // u16 可寻址范围时，逐级放宽位宽并重建。
  // 预扫描槽位数与必然入池的常量数，能确定必须使用 u16 操作数时直接跳过 u8
  // 候选；发出过程中遇到溢出错误后也据此剪掉不可能成功的后续候选，避免重复
  // 全量发射（原先最多 4 次）。
  const candidates: readonly [TargetWidth, OperandWidth][] = [
    [2, 1],
    [2, 2],
    [4, 1],
    [4, 2],
  ];
  let needWideOperands = prescanNeedsWideOperands(irs, slotMap);
  let needWideTargets = false;
  let lastError: unknown;
  for (const [targetWidth, operandWidth] of candidates) {
    if (needWideOperands && operandWidth === 1) continue;
    if (needWideTargets && targetWidth === 2) continue;
    try {
      return emitModule(targetWidth, operandWidth);
    } catch (error) {
      if (error instanceof OperandOverflowError) {
        needWideOperands = true;
        lastError = error;
        continue;
      }
      if (error instanceof JumpTargetOverflowError) {
        needWideTargets = true;
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

/**
 * 在正式发射前判断是否必然需要 u16 操作数。
 *
 * 两类下限都是精确且保守的：任一槽位下标大于 255，或常量池中必然存在的不同
 * 常量（函数名、push-const 等字面量、属性键）超过 256 个。其余来源（例如
 * 模板站点、位运算链计划）若使常量池越界，发射时的 OperandOverflowError 仍会
 * 触发回退并把后续 u8 候选剪掉。
 */
function prescanNeedsWideOperands(
  irs: readonly FunctionIR[],
  slotMap?: ReadonlyMap<BindingId, number>,
): boolean {
  for (const ir of irs) {
    if (ir.params.length + ir.locals.length > 256) return true;
  }
  if (slotMap !== undefined) {
    for (const slot of slotMap.values()) {
      if (slot > 255) return true;
    }
  }
  const keys = new Set<string>();
  const add = (value: Constant): void => {
    keys.add(constantKey(value));
  };
  for (const ir of irs) {
    if (ir.name !== undefined) add(ir.name);
    for (const block of ir.blocks) {
      for (const instruction of block.instructions) {
        switch (instruction.op) {
          case "push-const":
          case "store-const-local":
          case "accum-const-local":
          case "accum-local-const-loop-step":
          case "accum-local-mul-const":
            add(instruction.value);
            break;
          case "get-property-const-local":
          case "get-property-local-const-store":
          case "accum-index-loop-step":
          case "set-property-local-const":
          case "optional-get-property-const":
            add(instruction.key);
            break;
          case "nullish-select-local":
            add(instruction.value);
            break;
          case "set-property-const-local":
            add(instruction.key);
            add(instruction.value);
            break;
          case "make-object-keys":
            add(JSON.stringify(instruction.keys));
            break;
          case "load-template-cache":
          case "store-template-cache":
            add(instruction.site);
            break;
          case "prop-accum-const-local":
            add(instruction.rhs);
            break;
          case "cmp-local-prop-chain-const":
          case "inc-cmp-local-prop-chain-const":
            add(instruction.firstKey);
            add(instruction.secondKey);
            break;
          default:
            break;
        }
        if (keys.size > 256) return true;
      }
    }
  }
  return false;
}

/** 编译单个函数 IR（保留旧接口）。 */
export function compileIR(ir: FunctionIR): BytecodeModule {
  return compileFunctionIRs([ir]);
}

/**
 * 识别基本块内「入口函数名作为被调用者」的调用位置。
 *
 * 返回：调用指令下标 → 实参个数。`LOAD_ENTRY_FUNC` 仍按原位置发射，从而保持
 * 「先解析被调用者、再求值实参」的求值顺序与遮蔽 / TDZ 语义；只是把调用点
 * 换成 `CALL_SELF`，运行时若栈上的被调用者就是入口函数句柄则直接建帧。
 * 为避免误判栈上来源，只跟踪参数求值过程中明确已知栈效果的指令形态。
 */
function findSelfCalls(
  instructions: readonly IRInstruction[],
  entryGlobalName: string | undefined,
): Map<number, number> {
  const result = new Map<number, number>();
  if (entryGlobalName === undefined) return result;
  const arity = (instruction: IRInstruction): [number, number] | undefined => {
    switch (instruction.op) {
      case "push-const":
      case "push-undefined":
      case "load-local":
      case "load-this":
      case "load-global":
      case "load-up":
      case "load-well-known-symbol":
      case "get-property-local-const":
        return [0, 1];
      case "load-local2":
        return [0, 2];
      case "binary-const":
      case "unary":
      case "to-numeric":
      case "get-property-const":
        return [1, 1];
      case "binary":
      case "nullish-select":
        return [2, 1];
      default:
        return undefined;
    }
  };
  for (let i = 0; i < instructions.length; i++) {
    const callee = instructions[i]!;
    if (callee.op !== "load-global" || callee.name !== entryGlobalName) {
      continue;
    }
    let above = 0;
    for (let j = i + 1; j < instructions.length; j++) {
      const cur = instructions[j]!;
      if (cur.op === "call") {
        if (cur.undefThis !== true) break;
        const pops = cur.argc + 1;
        if (pops === above + 1) {
          result.set(j, cur.argc);
          break;
        }
        if (pops > above) break;
        above = above - pops + 1;
        continue;
      }
      const span = arity(cur);
      if (span === undefined) break;
      const [pop, push] = span;
      if (pop > above) break;
      above = above - pop + push;
    }
  }
  return result;
}

function matchSelfCallSubConst(
  instructions: readonly IRInstruction[],
  index: number,
  entryGlobalName: string | undefined,
  selfCalls: Map<number, number>,
): { slot: BindingId; value: Constant } | undefined {
  if (entryGlobalName === undefined) return undefined;
  const callee = instructions[index];
  const load = instructions[index + 1];
  const sub = instructions[index + 2];
  const call = instructions[index + 3];
  if (
    callee?.op !== "load-global" ||
    callee.name !== entryGlobalName ||
    load?.op !== "load-local" ||
    sub?.op !== "binary-const" ||
    sub.operator !== "-" ||
    call?.op !== "call" ||
    call.undefThis !== true ||
    call.argc !== 1 ||
    selfCalls.get(index + 3) !== 1
  ) {
    return undefined;
  }
  return { slot: load.binding, value: sub.value };
}

/** 循环计划运算符 → 计划编码中的运算符编号。 */
const LOOP_PLAN_OP_CODE: Record<"+" | "-" | "*" | "/" | "%", number> = {
  "+": LOOP_OP_ADD,
  "-": LOOP_OP_SUB,
  "*": LOOP_OP_MUL,
  "/": LOOP_OP_DIV,
  "%": LOOP_OP_MOD,
};

/** 把程序计划的 mini 指令序列编码为嵌套数组。 */
function encodeLoopProgramPayload(
  program: readonly LoopProgramOp[],
  slot: (binding: BindingId) => number,
): unknown[] {
  const binCode = (op: string): number => {
    const code = miniBinaryCode(op);
    if (code === undefined) {
      throw new Error(`loop plan: unsupported binary operator ${op}`);
    }
    return code;
  };
  const unaryCode = (op: string): number => {
    const code = miniUnaryCode(op);
    if (code === undefined) {
      throw new Error(`loop plan: unsupported unary operator ${op}`);
    }
    return code;
  };
  return program.map((ins): unknown[] => {
    switch (ins.op) {
      case "load":
        return [MINI_OP_LOAD, slot(ins.slot)];
      case "load2":
        return [MINI_OP_LOAD2, slot(ins.first), slot(ins.second)];
      case "push":
        return [MINI_OP_PUSH, encodeLoopPlanConstant(ins.value)];
      case "store":
        return [MINI_OP_STORE, slot(ins.slot)];
      case "binary":
        return [MINI_OP_BINARY, binCode(ins.operator)];
      case "binary-const":
        return [
          MINI_OP_BINARY_CONST,
          binCode(ins.operator),
          encodeLoopPlanConstant(ins.value),
        ];
      case "unary":
        return [MINI_OP_UNARY, unaryCode(ins.operator)];
      case "accum-local":
        return [
          MINI_OP_ACCUM_LOCAL,
          slot(ins.first),
          slot(ins.second),
          binCode(ins.operator),
        ];
      case "accum-const":
        return [
          MINI_OP_ACCUM_CONST,
          slot(ins.slot),
          binCode(ins.operator),
          encodeLoopPlanConstant(ins.value),
        ];
      case "accum-mul-const":
        return [
          MINI_OP_ACCUM_MUL_CONST,
          slot(ins.target),
          slot(ins.first),
          encodeLoopPlanConstant(ins.value),
        ];
      case "inc":
        return [MINI_OP_INC, slot(ins.slot), ins.delta];
      case "resolve-array-spread":
        return [MINI_OP_RESOLVE_SPREAD, ins.count];
      case "switch-accum":
        return [
          MINI_OP_SWITCH_ACCUM,
          slot(ins.slot),
          binCode(ins.operator),
          ins.min,
          encodeLoopPlanConstant(ins.defaultValue),
          ins.values.map((value) => encodeLoopPlanConstant(value)),
        ];
      case "assign":
        return [MINI_OP_ASSIGN, slot(ins.dst), slot(ins.src)];
      case "binary-local":
        return [
          MINI_OP_BINARY_LOCAL,
          slot(ins.dst),
          slot(ins.left),
          slot(ins.right),
          binCode(ins.operator),
        ];
      case "binary-const-local":
        return [
          MINI_OP_BINARY_CONST_LOCAL,
          slot(ins.dst),
          slot(ins.src),
          binCode(ins.operator),
          encodeLoopPlanConstant(ins.value),
        ];
      case "accum-nested":
        return [
          MINI_OP_ACCUM_NESTED,
          slot(ins.dst),
          slot(ins.a),
          slot(ins.b),
          binCode(ins.inner),
          binCode(ins.outer),
        ];
      case "accum-nested-const":
        return [
          MINI_OP_ACCUM_NESTED_CONST,
          slot(ins.dst),
          slot(ins.a),
          binCode(ins.inner),
          encodeLoopPlanConstant(ins.value),
          binCode(ins.outer),
        ];
      case "accum-nested3":
        return [
          MINI_OP_ACCUM_NESTED3,
          slot(ins.dst),
          slot(ins.a),
          slot(ins.b),
          slot(ins.c),
          binCode(ins.p1),
          binCode(ins.p2),
          binCode(ins.outer),
        ];
      case "get-property":
        return [MINI_OP_GET_PROPERTY];
      case "optional-get":
        return [
          MINI_OP_OPTIONAL_GET,
          slot(ins.target),
          slot(ins.source),
          encodeLoopPlanConstant(ins.key),
        ];
      case "nullish-select":
        return [
          MINI_OP_NULLISH_SELECT,
          slot(ins.slot),
          encodeLoopPlanConstant(ins.value),
        ];
      case "jump":
        return [MINI_OP_JUMP, ins.target];
      case "branch-if-false":
        return [MINI_OP_BRANCH_IF_FALSE, ins.target];
      case "branch-cmp":
        return [
          MINI_OP_BRANCH_CMP,
          slot(ins.first),
          slot(ins.second),
          binCode(ins.operator),
          ins.target,
        ];
      case "branch-cmp-const":
        return [
          MINI_OP_BRANCH_CMP_CONST,
          slot(ins.slot),
          binCode(ins.operator),
          encodeLoopPlanConstant(ins.value),
          ins.target,
        ];
      case "get-property-dynamic":
        return [MINI_OP_GET_PROPERTY_DYNAMIC, slot(ins.base), slot(ins.key)];
      case "accum-index-local":
        return [
          MINI_OP_ACCUM_INDEX_LOCAL,
          slot(ins.target),
          slot(ins.base),
          slot(ins.index),
          binCode(ins.operator),
        ];
      case "get-property-const":
        return [MINI_OP_GET_PROPERTY_CONST, encodeLoopPlanConstant(ins.key)];
      case "get-property-local-const":
        return [
          MINI_OP_GET_PROPERTY_LOCAL_CONST,
          slot(ins.slot),
          encodeLoopPlanConstant(ins.key),
        ];
    }
  });
}

/** 把 `loop-plan` IR 指令编成常量池里的计划 JSON 字符串。 */
function encodeLoopPlanPayload(
  instruction: LoopPlanInstruction,
  slotOf: Map<BindingId, number>,
): string {
  const slot = (binding: BindingId): number => requireSlot(slotOf, binding);
  const precheck = instruction.precheck ? 1 : 0;
  switch (instruction.kind) {
    case "accum-local":
      return JSON.stringify({
        k: LOOP_PLAN_ACCUM_LOCAL,
        p: precheck,
        t: slot(instruction.target),
        f: slot(instruction.first),
        i: slot(instruction.index),
        b: slot(instruction.bound),
        o: instruction.operator === "+" ? LOOP_OP_ADD : LOOP_OP_MUL,
      });
    case "accum-local-const":
      return JSON.stringify({
        k: LOOP_PLAN_ACCUM_LOCAL_CONST,
        p: precheck,
        t: slot(instruction.target),
        f: slot(instruction.first),
        i: slot(instruction.index),
        v: encodeLoopPlanConstant(instruction.value),
      });
    case "accum-const":
      return JSON.stringify({
        k: LOOP_PLAN_ACCUM_CONST,
        p: precheck,
        t: slot(instruction.target),
        i: slot(instruction.index),
        b: slot(instruction.bound),
        o: LOOP_PLAN_OP_CODE[instruction.operator],
        v: encodeLoopPlanConstant(instruction.value),
      });
    case "accum-local-arith":
      return JSON.stringify({
        k: LOOP_PLAN_ACCUM_LOCAL_ARITH,
        p: precheck,
        t: slot(instruction.target),
        f: slot(instruction.first),
        i: slot(instruction.index),
        b: slot(instruction.bound),
        o: LOOP_PLAN_OP_CODE[instruction.operator],
      });
    case "accum-local-mul-const":
      return JSON.stringify({
        k: LOOP_PLAN_ACCUM_LOCAL_MUL_CONST,
        p: precheck,
        t: slot(instruction.target),
        i: slot(instruction.index),
        b: slot(instruction.bound),
        v: encodeLoopPlanConstant(instruction.value),
      });
    case "accum-index":
      return JSON.stringify({
        k: LOOP_PLAN_ACCUM_INDEX,
        p: precheck,
        t: slot(instruction.target),
        a: slot(instruction.base),
        i: slot(instruction.index),
        v: encodeLoopPlanConstant(instruction.key),
      });
    case "array-for-of":
      return JSON.stringify({
        k: LOOP_PLAN_ARRAY_FOR_OF,
        p: 0,
        a: slot(instruction.arr),
        i: slot(instruction.index),
        g: slot(instruction.binding),
        t: slot(instruction.target),
      });
    case "iterator-for-of":
      return JSON.stringify({
        k: LOOP_PLAN_ITERATOR_FOR_OF,
        p: 0,
        a: slot(instruction.iterator),
        f: slot(instruction.next),
        g: slot(instruction.binding),
        t: slot(instruction.target),
      });
    case "array-for-of-destructure":
      return JSON.stringify({
        k: LOOP_PLAN_ARRAY_FOR_OF_DESTRUCTURE,
        p: 0,
        a: slot(instruction.arr),
        i: slot(instruction.index),
        n: instruction.bindings.map(slot),
        w: encodeLoopProgramPayload(instruction.program, slot),
      });
    case "iterator-for-of-destructure":
      return JSON.stringify({
        k: LOOP_PLAN_ITERATOR_FOR_OF_DESTRUCTURE,
        p: 0,
        a: slot(instruction.iterator),
        f: slot(instruction.next),
        n: instruction.bindings.map(slot),
        w: encodeLoopProgramPayload(instruction.program, slot),
      });
    case "iterator-fast-for-of-destructure":
      return JSON.stringify({
        k: LOOP_PLAN_ITERATOR_FAST_FOR_OF_DESTRUCTURE,
        p: 0,
        a: slot(instruction.iterator),
        n: instruction.bindings.map(slot),
        w: encodeLoopProgramPayload(instruction.program, slot),
      });
    case "array-for-of-program":
      return JSON.stringify({
        k: LOOP_PLAN_ARRAY_FOR_OF_PROGRAM,
        p: 0,
        a: slot(instruction.arr),
        i: slot(instruction.index),
        g: slot(instruction.binding),
        w: encodeLoopProgramPayload(instruction.program, slot),
      });
    case "iterator-for-of-program":
      return JSON.stringify({
        k: LOOP_PLAN_ITERATOR_FOR_OF_PROGRAM,
        p: 0,
        a: slot(instruction.iterator),
        f: slot(instruction.next),
        g: slot(instruction.binding),
        w: encodeLoopProgramPayload(instruction.program, slot),
      });
    case "iterator-fast-for-of-program":
      return JSON.stringify({
        k: LOOP_PLAN_ITERATOR_FAST_FOR_OF_PROGRAM,
        p: 0,
        a: slot(instruction.iterator),
        g: slot(instruction.binding),
        w: encodeLoopProgramPayload(instruction.program, slot),
      });
    case "for-in":
      return JSON.stringify({
        k: LOOP_PLAN_FOR_IN,
        p: 0,
        a: slot(instruction.obj),
        f: slot(instruction.keys),
        i: slot(instruction.index),
        g: slot(instruction.key),
        w: encodeLoopProgramPayload(instruction.program, slot),
      });
    case "program": {
      const binCode = (op: string): number => {
        const code = miniBinaryCode(op);
        if (code === undefined) {
          throw new Error(`loop plan: unsupported binary operator ${op}`);
        }
        return code;
      };
      const unaryCode = (op: string): number => {
        const code = miniUnaryCode(op);
        if (code === undefined) {
          throw new Error(`loop plan: unsupported unary operator ${op}`);
        }
        return code;
      };
      const compareCode = loopCompareCode(instruction.compare);
      if (compareCode === undefined) {
        throw new Error(
          `loop plan: unsupported compare operator ${instruction.compare}`,
        );
      }
      const payload: Record<string, unknown> = {
        k: LOOP_PLAN_PROGRAM,
        p: precheck,
        i: slot(instruction.index),
        s: instruction.step,
        q: compareCode,
      };
      if (instruction.bound.kind === "local") {
        payload.b = slot(instruction.bound.slot);
      } else if (instruction.bound.kind === "const") {
        payload.c = encodeLoopPlanConstant(instruction.bound.value);
      } else if (instruction.bound.kind === "prop") {
        payload.a = slot(instruction.bound.base);
        payload.v = encodeLoopPlanConstant(instruction.bound.key);
      } else {
        payload.a = slot(instruction.bound.base);
        payload.v = encodeLoopPlanConstant(instruction.bound.firstKey);
        payload.y = encodeLoopPlanConstant(instruction.bound.secondKey);
      }
      payload.w = instruction.program.map((ins) => {
        switch (ins.op) {
          case "load":
            return [MINI_OP_LOAD, slot(ins.slot)];
          case "load2":
            return [MINI_OP_LOAD2, slot(ins.first), slot(ins.second)];
          case "push":
            return [MINI_OP_PUSH, encodeLoopPlanConstant(ins.value)];
          case "store":
            return [MINI_OP_STORE, slot(ins.slot)];
          case "binary":
            return [MINI_OP_BINARY, binCode(ins.operator)];
          case "binary-const":
            return [
              MINI_OP_BINARY_CONST,
              binCode(ins.operator),
              encodeLoopPlanConstant(ins.value),
            ];
          case "unary":
            return [MINI_OP_UNARY, unaryCode(ins.operator)];
          case "accum-local":
            return [
              MINI_OP_ACCUM_LOCAL,
              slot(ins.first),
              slot(ins.second),
              binCode(ins.operator),
            ];
          case "accum-const":
            return [
              MINI_OP_ACCUM_CONST,
              slot(ins.slot),
              binCode(ins.operator),
              encodeLoopPlanConstant(ins.value),
            ];
          case "accum-mul-const":
            return [
              MINI_OP_ACCUM_MUL_CONST,
              slot(ins.target),
              slot(ins.first),
              encodeLoopPlanConstant(ins.value),
            ];
          case "inc":
            return [MINI_OP_INC, slot(ins.slot), ins.delta];
          case "resolve-array-spread":
            return [MINI_OP_RESOLVE_SPREAD, ins.count];
          case "switch-accum":
            return [
              MINI_OP_SWITCH_ACCUM,
              slot(ins.slot),
              binCode(ins.operator),
              ins.min,
              encodeLoopPlanConstant(ins.defaultValue),
              ins.values.map((value) => encodeLoopPlanConstant(value)),
            ];
          case "assign":
            return [MINI_OP_ASSIGN, slot(ins.dst), slot(ins.src)];
          case "binary-local":
            return [
              MINI_OP_BINARY_LOCAL,
              slot(ins.dst),
              slot(ins.left),
              slot(ins.right),
              binCode(ins.operator),
            ];
          case "binary-const-local":
            return [
              MINI_OP_BINARY_CONST_LOCAL,
              slot(ins.dst),
              slot(ins.src),
              binCode(ins.operator),
              encodeLoopPlanConstant(ins.value),
            ];
          case "accum-nested":
            return [
              MINI_OP_ACCUM_NESTED,
              slot(ins.dst),
              slot(ins.a),
              slot(ins.b),
              binCode(ins.inner),
              binCode(ins.outer),
            ];
          case "accum-nested-const":
            return [
              MINI_OP_ACCUM_NESTED_CONST,
              slot(ins.dst),
              slot(ins.a),
              binCode(ins.inner),
              encodeLoopPlanConstant(ins.value),
              binCode(ins.outer),
            ];
          case "accum-nested3":
            return [
              MINI_OP_ACCUM_NESTED3,
              slot(ins.dst),
              slot(ins.a),
              slot(ins.b),
              slot(ins.c),
              binCode(ins.p1),
              binCode(ins.p2),
              binCode(ins.outer),
            ];
          case "get-property":
            return [MINI_OP_GET_PROPERTY];
          case "optional-get":
            return [
              MINI_OP_OPTIONAL_GET,
              slot(ins.target),
              slot(ins.source),
              encodeLoopPlanConstant(ins.key),
            ];
          case "nullish-select":
            return [
              MINI_OP_NULLISH_SELECT,
              slot(ins.slot),
              encodeLoopPlanConstant(ins.value),
            ];
          case "jump":
            return [MINI_OP_JUMP, ins.target];
          case "branch-if-false":
            return [MINI_OP_BRANCH_IF_FALSE, ins.target];
          case "branch-cmp":
            return [
              MINI_OP_BRANCH_CMP,
              slot(ins.first),
              slot(ins.second),
              binCode(ins.operator),
              ins.target,
            ];
          case "branch-cmp-const":
            return [
              MINI_OP_BRANCH_CMP_CONST,
              slot(ins.slot),
              binCode(ins.operator),
              encodeLoopPlanConstant(ins.value),
              ins.target,
            ];
          case "get-property-dynamic":
            return [
              MINI_OP_GET_PROPERTY_DYNAMIC,
              slot(ins.base),
              slot(ins.key),
            ];
          case "accum-index-local":
            return [
              MINI_OP_ACCUM_INDEX_LOCAL,
              slot(ins.target),
              slot(ins.base),
              slot(ins.index),
              binCode(ins.operator),
            ];
          case "get-property-const":
            return [
              MINI_OP_GET_PROPERTY_CONST,
              encodeLoopPlanConstant(ins.key),
            ];
          case "get-property-local-const":
            return [
              MINI_OP_GET_PROPERTY_LOCAL_CONST,
              slot(ins.slot),
              encodeLoopPlanConstant(ins.key),
            ];
        }
      });
      return JSON.stringify(payload);
    }
  }
}

function emitInstruction(
  builder: BytecodeBuilder,
  instruction: IRInstruction,
  slotOf: Map<BindingId, number>,
  entryGlobalName: string | undefined,
  selfCallArgc: number | undefined,
  skipGuardMarks: boolean,
): void {
  switch (instruction.op) {
    case "guard-self-callee":
      builder.guardSelfCallee();
      return;
    case "loop-plan":
      builder.loopPlan(
        builder.addConstant(encodeLoopPlanPayload(instruction, slotOf)),
      );
      return;
    case "push-const":
      builder.pushConst(instruction.value);
      return;
    case "push-undefined":
      builder.pushUndefined();
      return;
    case "load-local":
      builder.loadLocal(requireSlot(slotOf, instruction.binding));
      return;
    case "store-local": {
      const targetSlot = requireSlot(slotOf, instruction.binding);
      // 窥孔优化：`load-local a; store-local b` 合并为 COPY_LOCAL_TO_ACC_AND_STORE
      const lastStOp = builder.getLastOp();
      if (
        lastStOp === OP.LOAD_LOCAL &&
        builder.getLastOperand() !== undefined
      ) {
        const sourceSlot = builder.getLastOperand()!;
        if (sourceSlot !== targetSlot) {
          builder.copyLocalToAccAndStore(sourceSlot, targetSlot);
          return;
        }
      }
      builder.storeLocal(targetSlot);
      return;
    }
    case "store-const-local":
      // 窥孔优化：`slot = constant` 合并为单条超级指令，省去多次分发。
      builder.loadConstToAccAndStore(
        requireSlot(slotOf, instruction.binding),
        builder.addConstant(instruction.value),
      );
      return;
    case "get-property-const-local":
      builder.getPropConstLocal(
        requireSlot(slotOf, instruction.binding),
        builder.addConstant(instruction.key),
      );
      return;
    case "get-property-local-const-store":
      builder.getPropLocalConstStore(
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.source),
        builder.addConstant(instruction.key),
      );
      return;
    case "declare-global-var":
      builder.declareGlobalVar(instruction.name);
      return;
    case "declare-global-lex":
      builder.declareGlobalLex(
        instruction.name,
        requireSlot(slotOf, instruction.binding),
      );
      return;
    case "copy-data-excluded":
      builder.copyDataExcluded(instruction.count);
      return;
    case "set-proto-literal":
      builder.setProtoLiteral();
      return;
    case "set-global-var":
      builder.setGlobalVar(instruction.name);
      return;
    case "resolve-global":
      builder.resolveGlobal(instruction.name);
      return;
    case "set-global-ref":
      builder.setGlobalRef(instruction.name);
      return;
    case "load-up":
      builder.loadUp(
        instruction.depth,
        requireSlot(slotOf, instruction.binding),
      );
      return;
    case "store-up":
      builder.storeUp(
        instruction.depth,
        requireSlot(slotOf, instruction.binding),
      );
      return;
    case "make-closure":
      builder.makeClosure(instruction.function);
      return;
    case "switch-int-table":
      builder.switchIntTable(
        instruction.min,
        instruction.targets,
        instruction.defaultTarget,
      );
      return;
    case "rest":
      builder.rest(instruction.start);
      return;
    case "make-class":
      builder.makeClass(instruction.ctor, instruction.noBrand === true);
      return;
    case "make-derived-class":
      builder.makeDerivedClass(instruction.ctor, instruction.noBrand === true);
      return;
    case "make-method":
      if (instruction.nameKey !== undefined) {
        builder.makeNamedMethod(
          instruction.function,
          requireSlot(slotOf, instruction.nameKey),
          instruction.namePrefix === "get"
            ? 1
            : instruction.namePrefix === "set"
              ? 2
              : 0,
        );
      } else {
        builder.makeMethod(instruction.function);
      }
      return;
    case "make-object-method":
      builder.makeObjectMethod(instruction.function);
      return;
    case "load-home":
      builder.loadHome();
      return;
    case "get-proto":
      builder.getProto();
      return;
    case "get-priv":
      builder.getPriv(instruction.priv, instruction.depth);
      return;
    case "set-priv":
      builder.setPriv(instruction.priv, instruction.depth);
      return;
    case "init-priv":
      builder.initPriv(instruction.priv, instruction.depth);
      return;
    case "get-priv-static":
      builder.getPrivStatic(instruction.priv);
      return;
    case "set-priv-static":
      builder.setPrivStatic(instruction.priv);
      return;
    case "init-priv-static":
      builder.initPrivStatic(instruction.priv);
      return;
    case "construct":
      builder.construct(instruction.argc);
      return;
    case "await":
      builder.await_();
      return;
    case "yield":
      builder.yield_();
      return;
    case "delete":
      builder.delete_();
      return;
    case "using":
      builder.using(instruction.isAsync);
      return;
    case "dispose":
      builder.dispose(instruction.isAsync);
      return;
    case "load-new-target":
      builder.loadNewTarget();
      return;
    case "super-call":
      builder.superCall(instruction.argc);
      return;
    case "set-construct-result":
      builder.setConstructResult();
      return;
    case "super-construct-spread":
      builder.constructSpread();
      return;
    case "yield-delegate":
      builder.yieldDelegate();
      return;
    case "load-import-meta":
      builder.loadImportMeta();
      return;
    case "dynamic-import":
      builder.dynamicImport(instruction.argc);
      return;
    case "typeof-global":
      builder.typeofGlobal();
      return;
    case "delete-global":
      builder.deleteGlobal(instruction.name);
      return;
    case "to-property-key":
      builder.toPropertyKey();
      return;
    case "prepare-ref-key":
      builder.prepareRefKey();
      return;
    case "to-numeric":
      builder.toNumeric();
      return;
    case "update-numeric":
      builder.updateNumeric(instruction.delta);
      return;
    case "inc-local":
      builder.incLocal(
        requireSlot(slotOf, instruction.binding),
        instruction.delta,
      );
      return;
    case "accum-local": {
      // 窥孔优化：`first = first op second` 合并为单条超级指令
      // *LocalToAccAndStore，省去多次分发。位运算符走 BIT_*_ACCUMULATE_LOCAL。
      const firstSlot = requireSlot(slotOf, instruction.first);
      const secondSlot = requireSlot(slotOf, instruction.second);
      const op = instruction.operator;
      if (op === "+" || op === "-" || op === "*" || op === "/" || op === "%") {
        switch (op) {
          case "+":
            builder.addLocalToAccAndStore(firstSlot, secondSlot);
            break;
          case "-":
            builder.subLocalToAccAndStore(firstSlot, secondSlot);
            break;
          case "*":
            builder.mulLocalToAccAndStore(firstSlot, secondSlot);
            break;
          case "/":
            builder.divLocalToAccAndStore(firstSlot, secondSlot);
            break;
          case "%":
            builder.modLocalToAccAndStore(firstSlot, secondSlot);
            break;
        }
      } else {
        builder.accumLocals(ACCUM_OPCODE[op], firstSlot, secondSlot);
      }
      return;
    }
    case "accum-const-local": {
      // 窥孔优化：`slot = slot op constant` 合并为单条超级指令
      // *ConstToAccAndStore，省去多次分发。位运算符走 BIT_*_CONST_ACCUMULATE_LOCAL。
      const slot = requireSlot(slotOf, instruction.binding);
      const constIndex = builder.addConstant(instruction.value);
      const op = instruction.operator;
      if (op === "+" || op === "-" || op === "*" || op === "/" || op === "%") {
        switch (op) {
          case "+":
            builder.addConstToAccAndStore(slot, constIndex);
            break;
          case "-":
            builder.subConstToAccAndStore(slot, constIndex);
            break;
          case "*":
            builder.mulConstToAccAndStore(slot, constIndex);
            break;
          case "/":
            builder.divConstToAccAndStore(slot, constIndex);
            break;
          case "%":
            builder.modConstToAccAndStore(slot, constIndex);
            break;
        }
      } else {
        builder.accumLocals(ACCUM_CONST_OPCODE[op], slot, constIndex);
      }
      return;
    }
    case "accum-local-index-local":
      builder.accumLocalIndex(
        ACCUM_INDEX_OPCODE[instruction.operator],
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.base),
        requireSlot(slotOf, instruction.index),
      );
      return;
    case "accum-index-loop-step":
      builder.accumIndexLoopStepShort(
        OP.ACCUM_INDEX_LOOP_STEP_SHORT,
        OP.ACCUM_INDEX_LOOP_STEP,
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.base),
        requireSlot(slotOf, instruction.index),
        builder.addConstant(instruction.key),
        blockLabel(instruction.loop),
      );
      return;
    case "accum-local-loop-step":
      builder.accumLocalLoopStepShort(
        instruction.operator === "*"
          ? OP.ACCUM_MUL_LOCAL_LOOP_STEP_SHORT
          : OP.ACCUM_LOCAL_LOOP_STEP_SHORT,
        instruction.operator === "*"
          ? OP.ACCUM_MUL_LOCAL_LOOP_STEP
          : OP.ACCUM_LOCAL_LOOP_STEP,
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.index),
        requireSlot(slotOf, instruction.bound),
        blockLabel(instruction.loop),
      );
      return;
    case "accum-local-const-loop-step":
      builder.accumLocalConstLoopStepShort(
        OP.ACCUM_LOCAL_CONST_LOOP_STEP_SHORT,
        OP.ACCUM_LOCAL_CONST_LOOP_STEP,
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.index),
        builder.addConstant(instruction.value),
        blockLabel(instruction.loop),
      );
      return;
    case "accum-const-loop-step": {
      const [shortOp, longOp] = ACCUM_CONST_LOOP_JUMP[instruction.operator];
      // 布局与常量上界循环步相同：3 个槽位 + 常量 + 跳转。
      // 操作数顺序 [target][index][bound][constIndex]。
      builder.accumLocalConstLoopStepShort(
        shortOp,
        longOp,
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.index),
        requireSlot(slotOf, instruction.bound),
        builder.addConstant(instruction.value),
        blockLabel(instruction.loop),
      );
      return;
    }
    case "accum-local-arith-loop-step": {
      const [shortOp, longOp] =
        ACCUM_LOCAL_ARITH_LOOP_JUMP[instruction.operator];
      builder.accumLocalLoopStepShort(
        shortOp,
        longOp,
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.index),
        requireSlot(slotOf, instruction.bound),
        blockLabel(instruction.loop),
      );
      return;
    }
    case "accum-local-mul-const-loop-step":
      // 操作数顺序 [target][index][bound][constIndex]，与常量上界循环步同布局。
      builder.accumLocalConstLoopStepShort(
        OP.ACCUM_LOCAL_MUL_CONST_LOOP_STEP_SHORT,
        OP.ACCUM_LOCAL_MUL_CONST_LOOP_STEP,
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.index),
        requireSlot(slotOf, instruction.bound),
        builder.addConstant(instruction.value),
        blockLabel(instruction.loop),
      );
      return;
    case "accum-local-mul":
      builder.accumLocalMul(
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
      );
      return;
    case "accum-local-mul-const":
      builder.accumLocalMulConst(
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.first),
        builder.addConstant(instruction.value),
      );
      return;
    case "accum-up-local":
      builder.accumUpvalueLocal(
        instruction.depth,
        requireSlot(slotOf, instruction.binding),
        requireSlot(slotOf, instruction.source),
        instruction.operator,
      );
      return;
    case "accum-up-up": {
      builder.accumUpvalueUp(
        instruction.depth,
        requireSlot(slotOf, instruction.binding),
        requireSlot(slotOf, instruction.source),
        instruction.operator,
      );
      return;
    }
    case "load-template-cache":
      builder.loadTemplateCache(instruction.site);
      return;
    case "store-template-cache":
      builder.storeTemplateCache(instruction.site);
      return;
    case "make-template-object":
      builder.makeTemplateObject();
      return;
    case "load-local-optional":
      builder.loadLocalOptional(requireSlot(slotOf, instruction.binding));
      return;
    case "define-field":
      builder.defineField();
      return;
    case "set-handle-brand":
      builder.setHandleBrand();
      return;
    case "init-brand":
      builder.initBrand();
      return;
    case "brand-check":
      builder.brandCheck(instruction.static);
      return;
    case "super-get":
      builder.superGet();
      return;
    case "super-check-this":
      builder.superCheckThis();
      return;
    case "super-set":
      builder.superSet();
      return;
    case "mark-const":
      // 已证明无保护时该状态位不会被读取，跳过发送。
      if (!skipGuardMarks) {
        builder.markConst(requireSlot(slotOf, instruction.binding));
      }
      return;
    case "has-priv":
      builder.hasPriv(instruction.priv, instruction.depth);
      return;
    case "check-dispose-error":
      builder.checkDisposeError();
      return;
    case "refresh-binding":
      builder.refreshBinding(requireSlot(slotOf, instruction.binding));
      return;
    case "mark-tdz":
      if (!skipGuardMarks) {
        builder.markTdz(requireSlot(slotOf, instruction.binding));
      }
      return;
    case "init-binding":
      builder.initBinding(requireSlot(slotOf, instruction.binding));
      return;
    case "init-const-binding":
      builder.initConstBinding(
        requireSlot(slotOf, instruction.binding),
        builder.addConstant(instruction.value),
      );
      return;
    case "init-local-binding":
      builder.initLocalBinding(
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.source),
      );
      return;
    case "init-undefined-binding":
      builder.initUndefinedBinding(requireSlot(slotOf, instruction.binding));
      return;
    case "init-fn-name":
      builder.initFnName(requireSlot(slotOf, instruction.binding));
      return;
    case "check-constructor":
      builder.checkConstructor();
      return;
    case "for-in-keys":
      builder.forInKeys();
      return;
    case "for-in-step":
      builder.forInStepShort(
        OP.FOR_IN_STEP_SHORT,
        OP.FOR_IN_STEP,
        requireSlot(slotOf, instruction.obj),
        requireSlot(slotOf, instruction.keys),
        requireSlot(slotOf, instruction.index),
        requireSlot(slotOf, instruction.key),
        blockLabel(instruction.target),
      );
      return;
    case "make-accessor":
      builder.makeAccessor(instruction.function);
      return;
    case "load-dynamic-home":
      builder.loadDynamicHome();
      return;
    case "get-iterator":
      builder.getIterator();
      return;
    case "iterator-step":
      builder.iteratorStep();
      return;
    case "iterator-step-value":
      builder.iteratorStepValue(
        requireSlot(slotOf, instruction.iterator),
        requireSlot(slotOf, instruction.done),
      );
      return;
    case "iterator-init":
      builder.iteratorInit(
        requireSlot(slotOf, instruction.iterator),
        requireSlot(slotOf, instruction.done),
      );
      return;
    case "iterator-close-if-not-done":
      builder.iteratorCloseIfNotDone(
        requireSlot(slotOf, instruction.iterator),
        requireSlot(slotOf, instruction.done),
      );
      return;
    case "iterator-open":
      builder.iteratorOpen();
      return;
    case "iterator-is-fast":
      builder.iteratorIsFast(requireSlot(slotOf, instruction.iterator));
      return;
    case "iterator-next-fast-branch":
      builder.iteratorNextFastBranch(
        requireSlot(slotOf, instruction.iterator),
        blockLabel(instruction.target),
      );
      return;
    case "iterator-next-slow-branch":
      builder.iteratorNextSlowBranch(
        requireSlot(slotOf, instruction.iterator),
        requireSlot(slotOf, instruction.next),
        blockLabel(instruction.target),
      );
      return;
    case "iterator-next-branch":
      builder.iteratorNextBranch(
        requireSlot(slotOf, instruction.iterator),
        requireSlot(slotOf, instruction.next),
        blockLabel(instruction.target),
        instruction.unchecked === true,
      );
      return;
    case "check-array-iterable":
      builder.checkArrayIterable(requireSlot(slotOf, instruction.arr));
      return;
    case "array-index-step-branch":
      builder.arrayIndexStepBranch(
        requireSlot(slotOf, instruction.arr),
        requireSlot(slotOf, instruction.index),
        blockLabel(instruction.target),
      );
      return;
    case "array-index-accum-loop-step":
      builder.arrayIndexAccumLoopStep(
        requireSlot(slotOf, instruction.arr),
        requireSlot(slotOf, instruction.index),
        requireSlot(slotOf, instruction.binding),
        requireSlot(slotOf, instruction.target),
        blockLabel(instruction.loop),
      );
      return;
    case "async-from-sync":
      builder.asyncFromSync();
      return;
    case "iterator-close":
      builder.iteratorClose();
      return;
    case "iterator-close-throw":
      builder.iteratorCloseThrow();
      return;
    case "load-arguments":
      builder.loadArguments();
      return;
    case "load-well-known-symbol":
      builder.loadWellKnownSymbol(instruction.name);
      return;
    case "is-intrinsic-symbol-dispose":
      builder.isIntrinsicSymbolDispose();
      return;
    case "cache-bigint-call":
      builder.cacheBigintCall(
        requireSlot(slotOf, instruction.binding),
        requireSlot(slotOf, instruction.target),
      );
      return;
    case "load-global":
      // 入口函数名的读取（典型是递归自调用）走入口句柄专化指令；运行时对
      // 全局词法遮蔽做守卫，其余全局名维持通用查找。
      if (
        entryGlobalName !== undefined &&
        instruction.name === entryGlobalName
      ) {
        builder.loadEntryFunc();
      } else {
        builder.loadGlobal(instruction.name);
      }
      return;
    case "load-this":
      builder.loadThis();
      return;
    case "new-object":
      builder.newObject();
      return;
    case "new-array":
      builder.newArray(instruction.length);
      return;
    case "new-bare-array":
      builder.newBareArray();
      return;
    case "spread-to-array":
      builder.spreadToArray();
      return;
    case "spread-append":
      builder.spreadAppend();
      return;
    case "finalize-array":
      builder.finalizeArray();
      return;
    case "make-array":
      builder.makeArray(instruction.count);
      return;
    case "resolve-array-spread":
      builder.resolveArraySpread(instruction.count);
      return;
    case "make-object":
      builder.makeObject(instruction.count);
      return;
    case "define-data-property":
      builder.defineDataProperty();
      return;
    case "define-class-member":
      if (instruction.kind === "method") builder.defineClassMethod();
      else if (instruction.kind === "get") builder.defineClassGetter();
      else builder.defineClassSetter();
      return;
    case "define-class-constructor":
      builder.defineClassConstructor();
      return;
    case "array-push":
      builder.arrayPush();
      return;
    case "set-function-name":
      builder.setFunctionName(instruction.value);
      return;
    case "set-function-name-key":
      builder.setFunctionNameKey(
        requireSlot(slotOf, instruction.key),
        instruction.prefix === "get" ? 1 : instruction.prefix === "set" ? 2 : 0,
      );
      return;
    case "copy-data-to":
      builder.copyDataTo();
      return;
    case "get-property":
      builder.getProp();
      return;
    case "get-property-const":
      builder.getPropConst(instruction.key);
      return;
    case "get-property-local-const":
      builder.getPropLocalConst(
        requireSlot(slotOf, instruction.binding),
        builder.addConstant(instruction.key),
      );
      return;
    case "optional-get-property-const":
      builder.optionalGetPropLocalConst(
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.source),
        builder.addConstant(instruction.key),
      );
      return;
    case "nullish-select-local":
      builder.nullishSelectLocal(
        requireSlot(slotOf, instruction.binding),
        builder.addConstant(instruction.value),
      );
      return;
    case "get-property-local-dynamic":
      builder.getPropLocalDynamic(
        requireSlot(slotOf, instruction.target),
        requireSlot(slotOf, instruction.key),
      );
      return;
    case "set-property-local":
      builder.setPropertyLocal(
        requireSlot(slotOf, instruction.obj),
        requireSlot(slotOf, instruction.key),
        requireSlot(slotOf, instruction.value),
      );
      return;
    case "set-property-local-const":
      builder.setPropertyLocalConst(
        requireSlot(slotOf, instruction.obj),
        requireSlot(slotOf, instruction.value),
        builder.addConstant(instruction.key),
      );
      return;
    case "set-property-const-local":
      builder.setPropertyConst2Local(
        requireSlot(slotOf, instruction.obj),
        builder.addConstant(instruction.key),
        builder.addConstant(instruction.value),
      );
      return;
    case "make-object-keys":
      builder.makeObjectKeys(
        builder.addConstant(JSON.stringify(instruction.keys)),
      );
      return;
    case "prop-accum-local":
      builder.propAccumLocal(
        PROP_ACCUM_LOCAL_OPCODE[instruction.operator],
        requireSlot(slotOf, instruction.obj),
        requireSlot(slotOf, instruction.key),
        requireSlot(slotOf, instruction.source),
        requireSlot(slotOf, instruction.result),
      );
      return;
    case "prop-accum-const-local":
      builder.propAccumConstLocal(
        PROP_ACCUM_CONST_LOCAL_OPCODE[instruction.operator],
        requireSlot(slotOf, instruction.obj),
        requireSlot(slotOf, instruction.key),
        requireSlot(slotOf, instruction.result),
        builder.addConstant(instruction.rhs),
      );
      return;
    case "copy-local": {
      const sourceSlot = requireSlot(slotOf, instruction.source);
      const targetSlot = requireSlot(slotOf, instruction.target);
      // shareLocalSlots 会把生命周期不重叠的临时槽合并到同一槽；临时槽自拷贝
      // 没有写保护 / TDZ 语义，直接省略一次分发。
      if (
        sourceSlot === targetSlot &&
        instruction.source >= TEMP_BINDING_BASE &&
        instruction.target >= TEMP_BINDING_BASE
      ) {
        return;
      }
      builder.copyLocal(sourceSlot, targetSlot);
      return;
    }
    case "load-local2":
      builder.loadLocal2(
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
      );
      return;
    case "add-locals":
      builder.addLocals(
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
      );
      return;
    case "cmp-branch": {
      const [shortOp, longOp] = COMPARE_JUMP[instruction.operator];
      builder.cmpLocalsShort(
        shortOp,
        longOp,
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
        blockLabel(instruction.target),
      );
      return;
    }
    case "cmp-local-const": {
      const [shortOp, longOp] = COMPARE_CONST_JUMP[instruction.operator];
      builder.cmpLocalConstShort(
        shortOp,
        longOp,
        requireSlot(slotOf, instruction.first),
        builder.addConstant(instruction.value),
        blockLabel(instruction.target),
      );
      return;
    }
    case "cmp-local-prop-const": {
      const [shortOp, longOp] = COMPARE_PROP_JUMP[instruction.operator];
      builder.cmpLocalPropShort(
        shortOp,
        longOp,
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
        builder.addConstant(instruction.key),
        blockLabel(instruction.target),
      );
      return;
    }
    case "cmp-local-prop-chain-const": {
      const isLess = instruction.operator === "<";
      builder.cmpLocalPropChainShort(
        isLess
          ? OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT
          : OP.CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT,
        isLess
          ? OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN
          : OP.CMP_LESS_EQUAL_LOCAL_PROP_CHAIN,
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
        builder.addConstant(instruction.firstKey),
        builder.addConstant(instruction.secondKey),
        blockLabel(instruction.target),
      );
      return;
    }
    case "inc-cmp-local": {
      const [shortOp, longOp] = INC_COMPARE_LOCALS_JUMP[instruction.operator];
      builder.cmpLocalsShort(
        shortOp,
        longOp,
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
        blockLabel(instruction.target),
      );
      return;
    }
    case "inc-cmp-local-prop-const": {
      const [shortOp, longOp] = INC_COMPARE_PROP_JUMP[instruction.operator];
      builder.cmpLocalPropShort(
        shortOp,
        longOp,
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
        builder.addConstant(instruction.key),
        blockLabel(instruction.target),
      );
      return;
    }
    case "inc-cmp-local-prop-chain-const": {
      const isLess = instruction.operator === "<";
      builder.incCmpLocalPropChainShort(
        isLess
          ? OP.INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT
          : OP.INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT,
        isLess
          ? OP.INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN
          : OP.INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN,
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
        builder.addConstant(instruction.firstKey),
        builder.addConstant(instruction.secondKey),
        blockLabel(instruction.target),
      );
      return;
    }
    case "sub-locals":
      builder.subLocals(
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
      );
      return;
    case "mul-locals":
      builder.mulLocals(
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
      );
      return;
    case "div-locals":
      builder.divLocals(
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
      );
      return;
    case "mod-locals":
      builder.modLocals(
        requireSlot(slotOf, instruction.first),
        requireSlot(slotOf, instruction.second),
      );
      return;
    case "set-property":
      builder.setProp();
      return;
    case "binary":
      emitBinary(builder, instruction.operator);
      return;
    case "binary-const": {
      // 上一条指令是 LOAD_LOCAL 时，builder 会把它原位收敛为
      // LOAD_LOCAL_*_CONST 融合指令（省一次压栈与分发）；否则退化为
      // `<OP>_CONST` 操作栈顶。
      const index = builder.addConstant(instruction.value);
      emitBinaryConst(builder, instruction.operator, index);
      return;
    }
    case "nullish-select":
      builder.nullishSelect();
      return;
    case "unary":
      emitUnary(builder, instruction.operator);
      return;
    case "dup":
      builder.dup();
      return;
    case "pop":
      builder.pop();
      return;
    case "call":
      if (selfCallArgc !== undefined && instruction.undefThis === true) {
        builder.callSelf(instruction.argc);
      } else if (instruction.undefThis === true) {
        builder.callUndef(instruction.argc);
      } else {
        builder.call(instruction.argc);
      }
      return;
  }
}

/**
 * 块尾「属性读取 + 比较 + branch」融合：直接发射带条件跳转的超级指令，
 * 替换原来的多条装载 / 属性读取 / 比较与条件分支。
 *
 * 只匹配块尾连续且操作数完整被覆盖的固定形状；不匹配时保持原指令流。
 */
interface BranchFusionMatch {
  readonly start: number;
  emit(
    builder: BytecodeBuilder,
    slotOf: Map<BindingId, number>,
    nextBlockId: number | undefined,
  ): void;
}

function matchBranchFusion(
  instructions: readonly IRInstruction[],
  terminator: Terminator,
): BranchFusionMatch | undefined {
  if (terminator.op !== "branch") return undefined;
  const n = instructions.length;
  const last = instructions[n - 1];
  const second = instructions[n - 2];
  const third = instructions[n - 3];
  const fourth = instructions[n - 4];
  const fifth = instructions[n - 5];

  const emitJumpThen = (
    builder: BytecodeBuilder,
    nextBlockId: number | undefined,
  ): void => {
    if (terminator.then !== nextBlockId) {
      builder.jumpShort(blockLabel(terminator.then));
    }
  };

  // `typeof base[key] === constant`：obj[k] 的 typeof 判定（for-in 热点）。
  // 两个槽位已由优化器融合为 `get-property-local-dynamic` 时是四指令形态；
  // 未融合（如接收者来自其他表达式）仍是 `load-local2 + get-property` 五指令。
  if (
    last?.op === "binary" &&
    last.operator === "===" &&
    second?.op === "push-const" &&
    third?.op === "unary" &&
    third.operator === "typeof" &&
    fourth?.op === "get-property-local-dynamic"
  ) {
    const prop = fourth;
    const constant = second.value;
    return {
      start: n - 4,
      emit(builder, slotOf, nextBlockId) {
        builder.typeofPropertyEqConstShort(
          OP.TYPEOF_PROPERTY_STRICT_EQUAL_CONST_SHORT,
          OP.TYPEOF_PROPERTY_STRICT_EQUAL_CONST,
          requireSlot(slotOf, prop.target),
          requireSlot(slotOf, prop.key),
          builder.addConstant(constant),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }
  if (
    last?.op === "binary" &&
    last.operator === "===" &&
    second?.op === "push-const" &&
    third?.op === "unary" &&
    third.operator === "typeof" &&
    fourth?.op === "get-property" &&
    fifth?.op === "load-local2"
  ) {
    const load = fifth;
    const constant = second.value;
    return {
      start: n - 5,
      emit(builder, slotOf, nextBlockId) {
        builder.typeofPropertyEqConstShort(
          OP.TYPEOF_PROPERTY_STRICT_EQUAL_CONST_SHORT,
          OP.TYPEOF_PROPERTY_STRICT_EQUAL_CONST,
          requireSlot(slotOf, load.first),
          requireSlot(slotOf, load.second),
          builder.addConstant(constant),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `first < base[key1][key2]` / `<=`：对象字段数组长度循环条件。
  if (
    last?.op === "binary" &&
    (last.operator === "<" || last.operator === "<=") &&
    second?.op === "get-property-const" &&
    third?.op === "get-property-const" &&
    fourth?.op === "load-local2"
  ) {
    const load = fourth;
    const firstKey = third;
    const secondKey = second;
    const isLess = last.operator === "<";
    return {
      start: n - 4,
      emit(builder, slotOf, nextBlockId) {
        builder.cmpLocalPropChainShort(
          isLess
            ? OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT
            : OP.CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT,
          isLess
            ? OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN
            : OP.CMP_LESS_EQUAL_LOCAL_PROP_CHAIN,
          requireSlot(slotOf, load.first),
          requireSlot(slotOf, load.second),
          builder.addConstant(firstKey.key),
          builder.addConstant(secondKey.key),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `base[key] === undefined`：动态键缺失检查（`depths[target] === undefined`）。
  if (
    last?.op === "binary" &&
    last.operator === "===" &&
    second?.op === "push-undefined" &&
    third?.op === "get-property-local-dynamic"
  ) {
    const prop = third;
    return {
      start: n - 3,
      emit(builder, slotOf, nextBlockId) {
        builder.cmpDynamicUndefinedShort(
          OP.CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC_SHORT,
          OP.CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC,
          requireSlot(slotOf, prop.target),
          requireSlot(slotOf, prop.key),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `base[key] !== other`：动态键属性与局部槽比较分支。
  if (
    last?.op === "binary" &&
    last.operator === "!==" &&
    second?.op === "load-local" &&
    third?.op === "get-property-local-dynamic"
  ) {
    const prop = third;
    const other = second;
    return {
      start: n - 3,
      emit(builder, slotOf, nextBlockId) {
        builder.cmpDynamicLocalShort(
          OP.CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL_SHORT,
          OP.CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL,
          requireSlot(slotOf, prop.target),
          requireSlot(slotOf, prop.key),
          requireSlot(slotOf, other.binding),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `first < base[index][key]` / `<=`：二维循环条件。
  if (
    last?.op === "binary" &&
    (last.operator === "<" || last.operator === "<=") &&
    second?.op === "get-property-const" &&
    third?.op === "get-property" &&
    fourth?.op === "load-local" &&
    fifth?.op === "load-local2"
  ) {
    const load = fifth;
    const index = fourth;
    const key = second.key;
    const operator = last.operator;
    return {
      start: n - 5,
      emit(builder, slotOf, nextBlockId) {
        if (operator === "<") {
          builder.cmpLocalIndexPropShort(
            OP.CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT,
            OP.CMP_LESS_THAN_LOCAL_INDEX_PROP,
            requireSlot(slotOf, load.first),
            requireSlot(slotOf, load.second),
            requireSlot(slotOf, index.binding),
            builder.addConstant(key),
            blockLabel(terminator.else),
          );
        } else {
          builder.cmpLocalIndexPropShort(
            OP.CMP_LESS_EQUAL_LOCAL_INDEX_PROP_SHORT,
            OP.CMP_LESS_EQUAL_LOCAL_INDEX_PROP,
            requireSlot(slotOf, load.first),
            requireSlot(slotOf, load.second),
            requireSlot(slotOf, index.binding),
            builder.addConstant(key),
            blockLabel(terminator.else),
          );
        }
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `base[index][key] < constant`：`base[index]` 已被优化器融合为
  // `get-property-local-dynamic`（五指令形态）。
  if (
    last?.op === "binary" &&
    last.operator === "<" &&
    second?.op === "push-const" &&
    third?.op === "get-property" &&
    fourth?.op === "load-local" &&
    fifth?.op === "get-property-local-dynamic"
  ) {
    const prop = fifth;
    const key = fourth;
    const constant = second.value;
    return {
      start: n - 5,
      emit(builder, slotOf, nextBlockId) {
        builder.cmpIndexPropConstShort(
          OP.CMP_LESS_THAN_INDEX_PROP_CONST_SHORT,
          OP.CMP_LESS_THAN_INDEX_PROP_CONST,
          requireSlot(slotOf, prop.target),
          requireSlot(slotOf, prop.key),
          requireSlot(slotOf, key.binding),
          builder.addConstant(constant),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }
  // `base[index][key] < constant`（未融合的旧形态）。
  if (
    n >= 6 &&
    last?.op === "binary" &&
    last.operator === "<" &&
    second?.op === "push-const" &&
    third?.op === "get-property" &&
    fourth?.op === "load-local" &&
    fifth?.op === "get-property" &&
    instructions[n - 6]?.op === "load-local2"
  ) {
    const load = instructions[n - 6] as Extract<
      IRInstruction,
      { op: "load-local2" }
    >;
    const key = fourth;
    const constant = second.value;
    return {
      start: n - 6,
      emit(builder, slotOf, nextBlockId) {
        builder.cmpIndexPropConstShort(
          OP.CMP_LESS_THAN_INDEX_PROP_CONST_SHORT,
          OP.CMP_LESS_THAN_INDEX_PROP_CONST,
          requireSlot(slotOf, load.first),
          requireSlot(slotOf, load.second),
          requireSlot(slotOf, key.binding),
          builder.addConstant(constant),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `base[index][key] === other`：`base[index]` 已被融合为动态键读取。
  if (
    last?.op === "binary" &&
    last.operator === "===" &&
    second?.op === "load-local" &&
    third?.op === "get-property" &&
    fourth?.op === "load-local" &&
    fifth?.op === "get-property-local-dynamic"
  ) {
    const prop = fifth;
    const key = fourth;
    const other = second;
    return {
      start: n - 5,
      emit(builder, slotOf, nextBlockId) {
        builder.cmpIndexPropLocalShort(
          OP.CMP_STRICT_EQUAL_INDEX_PROP_LOCAL_SHORT,
          OP.CMP_STRICT_EQUAL_INDEX_PROP_LOCAL,
          requireSlot(slotOf, prop.target),
          requireSlot(slotOf, prop.key),
          requireSlot(slotOf, key.binding),
          requireSlot(slotOf, other.binding),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }
  // `base[index][key] === other`（未融合的旧形态）。
  if (
    n >= 6 &&
    last?.op === "binary" &&
    last.operator === "===" &&
    second?.op === "load-local" &&
    third?.op === "get-property" &&
    fourth?.op === "load-local" &&
    fifth?.op === "get-property" &&
    instructions[n - 6]?.op === "load-local2"
  ) {
    const load = instructions[n - 6] as Extract<
      IRInstruction,
      { op: "load-local2" }
    >;
    const key = fourth;
    const other = second;
    return {
      start: n - 6,
      emit(builder, slotOf, nextBlockId) {
        builder.cmpIndexPropLocalShort(
          OP.CMP_STRICT_EQUAL_INDEX_PROP_LOCAL_SHORT,
          OP.CMP_STRICT_EQUAL_INDEX_PROP_LOCAL,
          requireSlot(slotOf, load.first),
          requireSlot(slotOf, load.second),
          requireSlot(slotOf, key.binding),
          requireSlot(slotOf, other.binding),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `load-local x` + `branch`：`if (x)` / `while (x)` 的真值分支。
  // 展开形态是读槽压栈再弹栈条件跳转；融合后直接读槽判断并跳转，栈效应为 0。
  if (last?.op === "load-local") {
    const binding = last.binding;
    return {
      start: n - 1,
      emit(builder, slotOf, nextBlockId) {
        builder.jumpIfLocalShort(
          OP.JUMP_IF_FALSE_LOCAL_SHORT,
          OP.JUMP_IF_FALSE_LOCAL,
          requireSlot(slotOf, binding),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `load-local x; unary !` + `branch`：`if (!x)` / `while (!x)`。
  // `!x` 只做 ToBoolean 后取反，没有副作用；分支为假（即 x 为真）时跳到 else。
  if (
    last?.op === "unary" &&
    last.operator === "!" &&
    second?.op === "load-local"
  ) {
    const binding = second.binding;
    return {
      start: n - 2,
      emit(builder, slotOf, nextBlockId) {
        builder.jumpIfLocalShort(
          OP.JUMP_IF_TRUE_LOCAL_SHORT,
          OP.JUMP_IF_TRUE_LOCAL,
          requireSlot(slotOf, binding),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }

  // `push-const k; binary 比较` + `branch`：栈顶值与常量的通用比较分支。
  // 覆盖 `i % 2 === 0`、`o.x > 0` 等「表达式结果与常量比较」的条件；前面的
  // 专化规则优先匹配更完整的形状，这里兜住其余情形。比较顺序保持原样，
  // 不交换左右操作数，避免对象常量与局部值之间的 ToPrimitive 顺序变化。
  if (
    last?.op === "binary" &&
    isCompareBinary(last.operator) &&
    second?.op === "push-const"
  ) {
    const operator = last.operator;
    const constant = second.value;
    return {
      start: n - 2,
      emit(builder, _slotOf, nextBlockId) {
        const [shortOp, longOp] = COMPARE_TOP_CONST_JUMP[operator];
        builder.cmpTopConstShort(
          shortOp,
          longOp,
          builder.addConstant(constant),
          blockLabel(terminator.else),
        );
        emitJumpThen(builder, nextBlockId);
      },
    };
  }
  return undefined;
}

/**
 * 跨块回边融合：`inc-local; jump condBlock`，且 condBlock 是
 * `first < base[index][key]` 条件分支 → 单条 INC_CMP_* 指令。
 *
 * 只处理两端都无异常处理器的纯块；condBlock 仍保留给首次进入循环，
 * 融合后的回边在比较为真时直接跳到循环体，为假时走原循环出口。
 */
interface IncBranchFusionMatch {
  readonly start: number;
  readonly terminator: Terminator;
  emit(builder: BytecodeBuilder, slotOf: Map<BindingId, number>): void;
}

function matchIncBranchFusion(
  block: BasicBlock,
  blocks: readonly BasicBlock[],
): IncBranchFusionMatch | undefined {
  if (
    block.handler !== undefined ||
    block.finallyHandler !== undefined ||
    block.terminator.op !== "jump"
  ) {
    return undefined;
  }
  const instructions = block.instructions;
  const incIndex = instructions.length - 1;
  const inc = instructions[incIndex];
  if (inc?.op !== "inc-local" || inc.delta !== 1) return undefined;
  if (instructions.length > 1) {
    // 仅在前缀指令不影响 inc 的输入时保留；此处保守只处理单条 inc。
    return undefined;
  }
  const jumpTarget = block.terminator.target;
  const cond = blocks.find((b) => b.id === jumpTarget);
  if (
    !cond ||
    cond.handler !== undefined ||
    cond.finallyHandler !== undefined ||
    cond.terminator.op !== "branch"
  ) {
    return undefined;
  }
  const ci = cond.instructions;
  // 形状 A：`first < base[key1][key2]`（对象字段数组长度循环条件）。
  if (ci.length === 4) {
    const load = ci[0];
    const firstKey = ci[1];
    const secondKey = ci[2];
    const cmp = ci[3];
    if (
      load?.op !== "load-local2" ||
      firstKey?.op !== "get-property-const" ||
      secondKey?.op !== "get-property-const" ||
      cmp?.op !== "binary" ||
      (cmp.operator !== "<" && cmp.operator !== "<=") ||
      load.first !== inc.binding
    ) {
      return undefined;
    }
    const thenTarget = cond.terminator.then;
    const elseTarget = cond.terminator.else;
    const isLess = cmp.operator === "<";
    return {
      start: incIndex,
      terminator: { op: "jump", target: elseTarget },
      emit(builder, slotOf) {
        builder.incCmpLocalPropChainShort(
          isLess
            ? OP.INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT
            : OP.INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT,
          isLess
            ? OP.INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN
            : OP.INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN,
          requireSlot(slotOf, load.first),
          requireSlot(slotOf, load.second),
          builder.addConstant(firstKey.key),
          builder.addConstant(secondKey.key),
          blockLabel(thenTarget),
        );
      },
    };
  }
  if (ci.length !== 5) return undefined;
  const load = ci[0];
  const index = ci[1];
  const prop = ci[2];
  const key = ci[3];
  const cmp = ci[4];
  if (
    load?.op !== "load-local2" ||
    index?.op !== "load-local" ||
    prop?.op !== "get-property" ||
    key?.op !== "get-property-const" ||
    cmp?.op !== "binary" ||
    (cmp.operator !== "<" && cmp.operator !== "<=") ||
    load.first !== inc.binding
  ) {
    return undefined;
  }
  const thenTarget = cond.terminator.then;
  const elseTarget = cond.terminator.else;
  const lt = cmp.operator === "<";
  return {
    start: incIndex,
    terminator: { op: "jump", target: elseTarget },
    emit(builder, slotOf) {
      builder.incCmpLocalIndexPropShort(
        lt
          ? OP.INC_CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT
          : OP.INC_CMP_LESS_EQUAL_LOCAL_INDEX_PROP_SHORT,
        lt
          ? OP.INC_CMP_LESS_THAN_LOCAL_INDEX_PROP
          : OP.INC_CMP_LESS_EQUAL_LOCAL_INDEX_PROP,
        requireSlot(slotOf, load.first),
        requireSlot(slotOf, load.second),
        requireSlot(slotOf, index.binding),
        builder.addConstant(key.key),
        blockLabel(thenTarget),
      );
    },
  };
}

function emitTerminator(
  builder: BytecodeBuilder,
  term: Terminator,
  nextBlockId?: number,
): void {
  switch (term.op) {
    case "jump":
      builder.jumpShort(blockLabel(term.target));
      return;
    case "branch":
      builder.jumpIfFalseShort(blockLabel(term.else));
      // 若 then 块紧邻其后，条件为真时可直接落下，省去无条件跳转。
      if (term.then !== nextBlockId) {
        builder.jumpShort(blockLabel(term.then));
      }
      return;
    case "return":
      // builder.return_() 会把同一基本块内紧邻的 PUSH_CONST / LOAD_LOCAL
      // 合并为 RETURN_CONST / RETURN_LOCAL（label() 重置窥孔状态，不会跨块）。
      builder.return_();
      return;
    case "throw":
      builder.throw_();
      return;
    case "unreachable":
      builder.halt();
      return;
  }
}

function emitBinary(builder: BytecodeBuilder, operator: BinaryOperator): void {
  switch (operator) {
    case "+":
      builder.add();
      return;
    case "-":
      builder.sub();
      return;
    case "*":
      builder.mul();
      return;
    case "/":
      builder.div();
      return;
    case "%":
      builder.mod();
      return;
    case "**":
      builder.exp();
      return;
    case "===":
      builder.strictEq();
      return;
    case "!==":
      builder.strictNeq();
      return;
    case "==":
      builder.eq();
      return;
    case "!=":
      builder.neq();
      return;
    case "<":
      builder.lt();
      return;
    case ">":
      builder.gt();
      return;
    case "<=":
      builder.lte();
      return;
    case ">=":
      builder.gte();
      return;
    case "&":
      builder.bitAnd();
      return;
    case "|":
      builder.bitOr();
      return;
    case "^":
      builder.bitXor();
      return;
    case "<<":
      builder.shl();
      return;
    case ">>":
      builder.shr();
      return;
    case ">>>":
      builder.ushr();
      return;
    case "instanceof":
      builder.instanceof_();
      return;
    case "in":
      builder.in_();
      return;
  }
}

function emitBinaryConst(
  builder: BytecodeBuilder,
  operator: BinaryOperator,
  index: number,
): void {
  switch (operator) {
    case "+":
      builder.addConst(index);
      return;
    case "-":
      builder.subConst(index);
      return;
    case "*":
      builder.mulConst(index);
      return;
    case "/":
      builder.divConst(index);
      return;
    case "%":
      builder.modConst(index);
      return;
    case "&":
      builder.bitAndConst(index);
      return;
    case "|":
      builder.bitOrConst(index);
      return;
    case "^":
      builder.bitXorConst(index);
      return;
    case "<<":
      builder.shlConst(index);
      return;
    case ">>":
      builder.shrConst(index);
      return;
    case ">>>":
      builder.ushrConst(index);
      return;
    default:
      throw new Error(
        `instruction fusion error: unsupported operator ${operator}`,
      );
  }
}

function emitUnary(builder: BytecodeBuilder, operator: UnaryOperator): void {
  switch (operator) {
    case "-":
      builder.neg();
      return;
    case "!":
      builder.not();
      return;
    case "+":
      // 一元加号执行 ToNumber（会触发 valueOf / 对 Symbol、BigInt 抛错）。
      builder.toNumber();
      return;
    case "typeof":
      builder.typeof_();
      return;
    case "void":
      builder.void_();
      return;
    case "~":
      builder.bitNot();
      return;
  }
}

function requireSlot(
  slotOf: Map<BindingId, number>,
  binding: BindingId,
): number {
  const slot = slotOf.get(binding);
  if (slot === undefined) {
    throw new Error(
      `bytecode compile error: binding ${binding} has no corresponding slot`,
    );
  }
  return slot;
}
