/**
 * 汇编器 / 构建器（Bytecode Builder）。
 *
 * 以“打标签 + 发指令”的方式在内存中拼装逻辑字节码，自动解析跳转标签并
 * 生成 {@link BytecodeModule}。它服务于 M1 的手写字节码测试，也是 M2
 * 编译器（IR → 字节码）的落地目标。
 */

import {
  FORMAT_VERSION,
  NO_NAME,
  type BytecodeModule,
  type Constant,
  type FunctionEntry,
  type OperandWidth,
  type TargetWidth,
} from "./container.js";
import { OP, instructionSize, type Opcode } from "./isa.js";

/** 跳转目标超出所选位宽时抛出，用于触发宽编码重建。 */
export class JumpTargetOverflowError extends Error {
  constructor(target: number) {
    super(`jump target ${target} does not fit in configured width`);
    this.name = "JumpTargetOverflowError";
  }
}

/** 非跳转操作数超出所选位宽时抛出，用于触发宽编码重建。 */
/**
 * 常量池去重键。
 *
 * `String(-0)` 与 `String(0)` 同为 "0"，必须显式区分，否则常量池去重会把
 * `-0` 合并成 `+0`，导致 `1 / -0 === -Infinity` 等符号语义丢失。
 */
export function constantKey(value: Constant): string {
  return Object.is(value, -0)
    ? "number:-0"
    : `${typeof value}:${String(value)}`;
}

export class OperandOverflowError extends Error {
  constructor(value: number) {
    super(`operand ${value} does not fit in configured width`);
    this.name = "OperandOverflowError";
  }
}

/**
 * 无保护变体替换表：函数同时满足 constFree 与 tdzFree 时，编译期已证明其
 * 所有槽位都不会触发 TDZ / const / 命名函数表达式写保护，把受保护指令原位
 * 改写为无保护变体，运行时无需逐条检查 Cell 属性。布局与基础指令一致，
 * 替换不改变指令长度、跳转偏移或异常表位置。
 */
const PLAIN_OPCODE_ALIAS = new Map<number, number>([
  [OP.LOAD_LOCAL, OP.PLAIN_LOAD_LOCAL],
  [OP.STORE_LOCAL, OP.PLAIN_STORE_LOCAL],
  [OP.COPY_LOCAL, OP.PLAIN_COPY_LOCAL],
  [OP.LOAD_LOCAL_PAIR, OP.PLAIN_LOAD_LOCAL_PAIR],
  [OP.GET_PROPERTY_LOCAL_CONST, OP.PLAIN_GET_PROPERTY_LOCAL_CONST],
  [OP.GET_PROPERTY_CONST_LOCAL, OP.PLAIN_GET_PROPERTY_CONST_LOCAL],
  [OP.GET_PROPERTY_LOCAL_CONST_STORE, OP.PLAIN_GET_PROPERTY_LOCAL_CONST_STORE],
  [OP.LOAD_CONST_TO_ACC_AND_STORE, OP.PLAIN_LOAD_CONST_TO_ACC_AND_STORE],
  [OP.ADD_LOCAL_TO_ACC_AND_STORE, OP.PLAIN_ADD_LOCAL_TO_ACC_AND_STORE],
  [OP.INIT_LOCAL_BINDING, OP.PLAIN_INIT_LOCAL_BINDING],
  [OP.INCREMENT_LOCAL, OP.PLAIN_INCREMENT_LOCAL],
  [OP.DECREMENT_LOCAL, OP.PLAIN_DECREMENT_LOCAL],
  [
    OP.CMP_LESS_THAN_LOCAL_CONST_SHORT,
    OP.PLAIN_CMP_LESS_THAN_LOCAL_CONST_SHORT,
  ],
  [
    OP.CMP_LESS_EQUAL_LOCAL_CONST_SHORT,
    OP.PLAIN_CMP_LESS_EQUAL_LOCAL_CONST_SHORT,
  ],
  [
    OP.CMP_GREATER_THAN_LOCAL_CONST_SHORT,
    OP.PLAIN_CMP_GREATER_THAN_LOCAL_CONST_SHORT,
  ],
  [
    OP.CMP_GREATER_EQUAL_LOCAL_CONST_SHORT,
    OP.PLAIN_CMP_GREATER_EQUAL_LOCAL_CONST_SHORT,
  ],
  [
    OP.CMP_STRICT_EQUAL_LOCAL_CONST_SHORT,
    OP.PLAIN_CMP_STRICT_EQUAL_LOCAL_CONST_SHORT,
  ],
  [
    OP.CMP_STRICT_NOT_EQUAL_LOCAL_CONST_SHORT,
    OP.PLAIN_CMP_STRICT_NOT_EQUAL_LOCAL_CONST_SHORT,
  ],
  [
    OP.CMP_LOOSE_EQUAL_LOCAL_CONST_SHORT,
    OP.PLAIN_CMP_LOOSE_EQUAL_LOCAL_CONST_SHORT,
  ],
  [
    OP.CMP_LOOSE_NOT_EQUAL_LOCAL_CONST_SHORT,
    OP.PLAIN_CMP_LOOSE_NOT_EQUAL_LOCAL_CONST_SHORT,
  ],
]);

/**
 * 平坦帧（flat frame）允许的非槽位敏感指令：这些指令只操作操作数栈 / 常量 /
 * 宿主对象，不读写当前帧的槽位环境，因此把环境换成裸值数组也不会影响语义。
 * 不在白名单里的指令（闭包、类、迭代器、异常清理等）一律保守放弃平坦帧。
 */
const FLAT_SAFE_OPCODES = new Set<number>([
  OP.PUSH_CONST,
  OP.PUSH_UNDEFINED,
  OP.DUP,
  OP.POP,
  OP.ADD,
  OP.SUB,
  OP.MUL,
  OP.DIV,
  OP.MOD,
  OP.NOT,
  OP.NEGATE,
  OP.TYPEOF,
  OP.VOID,
  OP.ADD_CONST,
  OP.SUB_CONST,
  OP.MUL_CONST,
  OP.DIV_CONST,
  OP.MOD_CONST,
  OP.BITWISE_AND,
  OP.BITWISE_OR,
  OP.BITWISE_XOR,
  OP.SHIFT_LEFT,
  OP.SHIFT_RIGHT,
  OP.SHIFT_RIGHT_UNSIGNED,
  OP.BITWISE_NOT,
  OP.EXP,
  OP.EQUAL_STRICT,
  OP.NOT_EQUAL_STRICT,
  OP.LESS_THAN,
  OP.GREATER_THAN,
  OP.LESS_EQUAL,
  OP.GREATER_EQUAL,
  OP.EQUAL_LOOSE,
  OP.NOT_EQUAL_LOOSE,
  OP.JUMP,
  OP.JUMP_IF_FALSE,
  OP.JUMP_SHORT,
  OP.JUMP_IF_FALSE_SHORT,
  OP.CALL,
  OP.RETURN,
  OP.THROW,
  OP.HALT,
  OP.LOAD_GLOBAL,
  OP.LOAD_THIS,
  OP.GET_PROPERTY,
  OP.SET_PROPERTY,
  OP.GET_PROPERTY_CONST,
  OP.GET_PROPERTY_LOCAL_DYNAMIC,
  OP.DEFINE_FIELD,
  OP.DEFINE_DATA_PROPERTY,
  OP.ARRAY_PUSH,
  OP.NEW_ARRAY,
  OP.NEW_OBJECT,
  OP.MAKE_ARRAY,
  OP.MAKE_OBJECT,
  OP.NEW_BARE_ARRAY,
  OP.FINALIZE_ARRAY,
  OP.BITWISE_AND_CONST,
  OP.BITWISE_OR_CONST,
  OP.BITWISE_XOR_CONST,
  OP.SHIFT_LEFT_CONST,
  OP.SHIFT_RIGHT_CONST,
  OP.SHIFT_RIGHT_UNSIGNED_CONST,
  OP.NULLISH_SELECT,
  OP.RETURN_CONST,
  OP.RETURN_LOCAL,
  OP.LOAD_LOCAL_ADD_CONST,
  OP.LOAD_LOCAL_SUB_CONST,
  OP.LOAD_LOCAL_MUL_CONST,
  OP.LOAD_LOCAL_DIV_CONST,
  OP.LOAD_LOCAL_MOD_CONST,
  OP.BITWISE_CHAIN,
  // 平坦帧带分支支持的原始指令：不新增 opcode，直接按环境形态走裸值分支。
  OP.MARK_TEMPORAL_DEAD_ZONE,
  OP.MARK_CONSTANT_BINDING,
  OP.INIT_BINDING,
  OP.INIT_CONST_BINDING,
  OP.INIT_UNDEFINED_BINDING,
  OP.CMP_LESS_THAN_LOCALS_SHORT,
  OP.INC_CMP_LESS_THAN_LOCALS_SHORT,
  OP.ADD_LOCAL_TO_ACC_AND_STORE,
  OP.ADD_CONST_TO_ACC_AND_STORE,
  OP.ADD_ACCUMULATE_MUL_LOCAL,
  OP.ADD_ACCUMULATE_MUL_CONST_LOCAL,
  OP.CMP_LESS_THAN_LOCAL_PROP_SHORT,
  OP.INC_CMP_LESS_THAN_LOCAL_PROP_SHORT,
  OP.ACCUM_INDEX_LOOP_STEP_SHORT,
  OP.ACCUM_INDEX_LOOP_STEP,
  OP.ACCUM_LOCAL_LOOP_STEP_SHORT,
  OP.ACCUM_LOCAL_LOOP_STEP,
  OP.ACCUM_MUL_LOCAL_LOOP_STEP_SHORT,
  OP.ACCUM_MUL_LOCAL_LOOP_STEP,
  OP.ACCUM_LOCAL_CONST_LOOP_STEP_SHORT,
  OP.ACCUM_LOCAL_CONST_LOOP_STEP,
  OP.ACCUM_ADD_CONST_LOOP_STEP_SHORT,
  OP.ACCUM_ADD_CONST_LOOP_STEP,
  OP.ACCUM_SUB_CONST_LOOP_STEP_SHORT,
  OP.ACCUM_SUB_CONST_LOOP_STEP,
  OP.ACCUM_MUL_CONST_LOOP_STEP_SHORT,
  OP.ACCUM_MUL_CONST_LOOP_STEP,
  OP.ACCUM_DIV_CONST_LOOP_STEP_SHORT,
  OP.ACCUM_DIV_CONST_LOOP_STEP,
  OP.ACCUM_MOD_CONST_LOOP_STEP_SHORT,
  OP.ACCUM_MOD_CONST_LOOP_STEP,
  OP.ACCUM_SUB_LOCAL_LOOP_STEP_SHORT,
  OP.ACCUM_SUB_LOCAL_LOOP_STEP,
  OP.ACCUM_MULTIPLY_LOCAL_LOOP_STEP_SHORT,
  OP.ACCUM_MULTIPLY_LOCAL_LOOP_STEP,
  OP.ACCUM_DIV_LOCAL_LOOP_STEP_SHORT,
  OP.ACCUM_DIV_LOCAL_LOOP_STEP,
  OP.ACCUM_MOD_LOCAL_LOOP_STEP_SHORT,
  OP.ACCUM_MOD_LOCAL_LOOP_STEP,
  OP.ACCUM_LOCAL_MUL_CONST_LOOP_STEP_SHORT,
  OP.ACCUM_LOCAL_MUL_CONST_LOOP_STEP,
  OP.CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT,
  OP.CMP_LESS_THAN_LOCAL_INDEX_PROP,
  OP.CMP_LESS_EQUAL_LOCAL_INDEX_PROP_SHORT,
  OP.CMP_LESS_EQUAL_LOCAL_INDEX_PROP,
  OP.CMP_LESS_THAN_INDEX_PROP_CONST_SHORT,
  OP.CMP_LESS_THAN_INDEX_PROP_CONST,
  OP.INC_CMP_LESS_THAN_LOCAL_INDEX_PROP_SHORT,
  OP.INC_CMP_LESS_THAN_LOCAL_INDEX_PROP,
  OP.INC_CMP_LESS_EQUAL_LOCAL_INDEX_PROP_SHORT,
  OP.INC_CMP_LESS_EQUAL_LOCAL_INDEX_PROP,
  OP.CMP_STRICT_EQUAL_INDEX_PROP_LOCAL_SHORT,
  OP.CMP_STRICT_EQUAL_INDEX_PROP_LOCAL,
  OP.TYPEOF_PROPERTY_STRICT_EQUAL_CONST_SHORT,
  OP.TYPEOF_PROPERTY_STRICT_EQUAL_CONST,
  OP.ADD_ACCUMULATE_LOCAL_INDEX,
  OP.SET_PROPERTY_LOCAL,
  OP.SET_PROPERTY_CONST_LOCAL,
  OP.SET_PROPERTY_CONST2_LOCAL,
  OP.OPTIONAL_GET_PROPERTY_CONST,
  OP.NULLISH_SELECT_LOCAL,
  OP.MAKE_OBJECT_KEYS,
  OP.PROP_ACCUM_ADD_LOCAL,
  OP.PROP_ACCUM_SUB_LOCAL,
  OP.PROP_ACCUM_MUL_LOCAL,
  OP.PROP_ACCUM_DIV_LOCAL,
  OP.PROP_ACCUM_MOD_LOCAL,
  OP.PROP_ACCUM_ADD_CONST_LOCAL,
  OP.PROP_ACCUM_SUB_CONST_LOCAL,
  OP.PROP_ACCUM_MUL_CONST_LOCAL,
  OP.PROP_ACCUM_DIV_CONST_LOCAL,
  OP.PROP_ACCUM_MOD_CONST_LOCAL,
  OP.JUMP_IF_FALSE_LOCAL_SHORT,
  OP.JUMP_IF_FALSE_LOCAL,
  OP.JUMP_IF_TRUE_LOCAL_SHORT,
  OP.JUMP_IF_TRUE_LOCAL,
  OP.CMP_LESS_THAN_TOP_CONST_SHORT,
  OP.CMP_LESS_THAN_TOP_CONST,
  OP.CMP_LESS_EQUAL_TOP_CONST_SHORT,
  OP.CMP_LESS_EQUAL_TOP_CONST,
  OP.CMP_GREATER_THAN_TOP_CONST_SHORT,
  OP.CMP_GREATER_THAN_TOP_CONST,
  OP.CMP_GREATER_EQUAL_TOP_CONST_SHORT,
  OP.CMP_GREATER_EQUAL_TOP_CONST,
  OP.CMP_STRICT_EQUAL_TOP_CONST_SHORT,
  OP.CMP_STRICT_EQUAL_TOP_CONST,
  OP.CMP_STRICT_NOT_EQUAL_TOP_CONST_SHORT,
  OP.CMP_STRICT_NOT_EQUAL_TOP_CONST,
  OP.CMP_LOOSE_EQUAL_TOP_CONST_SHORT,
  OP.CMP_LOOSE_EQUAL_TOP_CONST,
  OP.CMP_LOOSE_NOT_EQUAL_TOP_CONST_SHORT,
  OP.CMP_LOOSE_NOT_EQUAL_TOP_CONST,
  OP.LESS_THAN_LOCALS,
  OP.LESS_EQUAL_LOCALS,
  OP.GREATER_THAN_LOCALS,
  OP.GREATER_EQUAL_LOCALS,
  OP.STRICT_EQUAL_LOCALS,
  OP.STRICT_NOT_EQUAL_LOCALS,
  OP.LOOSE_EQUAL_LOCALS,
  OP.LOOSE_NOT_EQUAL_LOCALS,
  OP.GET_PROPERTY_LOCAL_CONST_CHAIN,
  OP.GET_PROPERTY_LOCAL_DYNAMIC_CONST,
  OP.GET_PROPERTY_CONST_CHAIN,
  OP.LOOP_PLAN,
  OP.GUARD_SELF_CALLEE,
  OP.DUP_GET_PROPERTY_CONST,
  OP.CALL_METHOD_CONST,
  OP.MUL_CONST_TO_ACC_AND_STORE,
  OP.PLAIN_INCREMENT_LOCAL,
  OP.PLAIN_DECREMENT_LOCAL,
  OP.SPREAD_ARRAY_LITERAL,
  OP.RESOLVE_ARRAY_SPREAD,
  OP.LOAD_WELL_KNOWN_SYMBOL,
  OP.LOAD_ENTRY_FUNC,
  OP.CACHE_BIGINT_CALL,
  OP.CALL_SELF,
  OP.CALL_SELF_LOCAL_SUB_CONST,
  // 仅当所有嵌套函数均无捕获时才会进入平坦帧判定（128 标志已清除），
  // 此时 MAKE_CLOSURE 传入的 parent 环境永不被解引用；SET_FUNCTION_NAME 只操作栈。
  OP.MAKE_CLOSURE,
  OP.SET_FUNCTION_NAME,
  // 属性链比较 / 读取与属性累加超级指令：处理器同时覆盖 Cell 与裸值数组。
  OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT,
  OP.CMP_LESS_THAN_LOCAL_PROP_CHAIN,
  OP.CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT,
  OP.CMP_LESS_EQUAL_LOCAL_PROP_CHAIN,
  OP.INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN_SHORT,
  OP.INC_CMP_LESS_THAN_LOCAL_PROP_CHAIN,
  OP.INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN_SHORT,
  OP.INC_CMP_LESS_EQUAL_LOCAL_PROP_CHAIN,
  OP.CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC_SHORT,
  OP.CMP_STRICT_EQUAL_UNDEFINED_LOCAL_DYNAMIC,
  OP.CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL_SHORT,
  OP.CMP_STRICT_NOT_EQUAL_LOCAL_DYNAMIC_LOCAL,
  OP.GET_PROPERTY_LOCAL_CONST_INDEX,
  OP.GET_PROPERTY_CONST_INDEX,
  OP.GET_PROPERTY_LOCAL_DYNAMIC_INDEX,
  OP.GET_PROPERTY_LOCAL_INDEX_CHAIN,
  OP.ADD_ACCUMULATE_LOCAL_PROP,
  OP.SUB_ACCUMULATE_LOCAL_PROP,
  OP.MUL_ACCUMULATE_LOCAL_PROP,
  OP.DIV_ACCUMULATE_LOCAL_PROP,
  OP.MOD_ACCUMULATE_LOCAL_PROP,
  OP.ADD_ACCUMULATE_LOCAL_PROP_PUSH,
  OP.SUB_ACCUMULATE_LOCAL_PROP_PUSH,
  OP.MUL_ACCUMULATE_LOCAL_PROP_PUSH,
  OP.DIV_ACCUMULATE_LOCAL_PROP_PUSH,
  OP.MOD_ACCUMULATE_LOCAL_PROP_PUSH,
  OP.ADD_ACCUMULATE_LOCAL_PROP_INDEX,
  OP.SUB_ACCUMULATE_LOCAL_PROP_INDEX,
  OP.MUL_ACCUMULATE_LOCAL_PROP_INDEX,
  OP.DIV_ACCUMULATE_LOCAL_PROP_INDEX,
  OP.MOD_ACCUMULATE_LOCAL_PROP_INDEX,
  OP.ADD_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  OP.SUB_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  OP.MUL_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  OP.DIV_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  OP.MOD_ACCUMULATE_LOCAL_PROP_INDEX_PUSH,
  OP.ADD_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  OP.SUB_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  OP.MUL_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  OP.DIV_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  OP.MOD_ACCUMULATE_LOCAL_DOUBLE_INDEX,
  OP.ADD_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
  OP.SUB_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
  OP.MUL_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
  OP.DIV_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
  OP.MOD_ACCUMULATE_LOCAL_DOUBLE_INDEX_PUSH,
]);

interface Fixup {
  /** 跳转目标操作数在函数代码中的起始下标。 */
  pos: number;
  label: string;
  /** 是否以短跳转（i8 相对）编码；越界时升格为长跳转。 */
  short?: boolean;
  /** 短跳转升格时使用的长跳转 Opcode。 */
  longOp?: Opcode;
  /**
   * 短跳转升格时要改写的那一个 opcode 字节的位置。
   *
   * 缺省是 `pos - 1`（操作数紧跟在 opcode 之后）。带前置操作数的融合指令
   * （`[op][slot][slot][rel]`）不能这么推，必须显式给出。
   */
  opcodePos?: number;
}

interface FunctionState {
  nameIndex: number;
  paramCount: number;
  length: number;
  localCount: number;
  code: number[];
  labels: Map<string, number>;
  fixups: Fixup[];
  exceptions: {
    start: number;
    end: number;
    handler: number;
    kind: "catch" | "finally";
  }[];
  flags: number;
  bodyOffset: number;
  /**
   * 禁止 RETURN_CONST / RETURN_LOCAL 融合（类构造器专用）。
   *
   * 构造器帧可能带 constructResult / derived 语义，普通 RETURN（case 77）
   * 会据此替换返回值；这两个专用指令为保持通用函数语义未实现该分支，
   * 因此构造器一律退回 `PUSH_CONST/LOAD_LOCAL; RETURN`。
   */
  suppressReturnFusion: boolean;
}

export interface BeginFunctionOptions {
  name?: string;
  paramCount?: number;
  length?: number;
  localCount?: number;
  /** 函数标志位（bit0 = async）。 */
  flags?: number;
  /** 见 FunctionState.suppressReturnFusion。 */
  suppressReturnFusion?: boolean;
}

/** 上值复合赋值（局部操作数）：操作符 → 对应 opcode 的映射。 */
const UPVALUE_LOCAL_OPCODE: Record<"+" | "-" | "*" | "/" | "%", Opcode> = {
  "+": OP.ADD_ACCUMULATE_UPVALUE_LOCAL,
  "-": OP.SUB_ACCUMULATE_UPVALUE_LOCAL,
  "*": OP.MUL_ACCUMULATE_UPVALUE_LOCAL,
  "/": OP.DIV_ACCUMULATE_UPVALUE_LOCAL,
  "%": OP.MOD_ACCUMULATE_UPVALUE_LOCAL,
};

/** 上值间复合赋值：操作符 → 对应 opcode 的映射。 */
const UPVALUE_UPVALUE_OPCODE: Record<"+" | "-" | "*" | "/" | "%", Opcode> = {
  "+": OP.ADD_ACCUMULATE_UPVALUE_UPVALUE,
  "-": OP.SUB_ACCUMULATE_UPVALUE_UPVALUE,
  "*": OP.MUL_ACCUMULATE_UPVALUE_UPVALUE,
  "/": OP.DIV_ACCUMULATE_UPVALUE_UPVALUE,
  "%": OP.MOD_ACCUMULATE_UPVALUE_UPVALUE,
};

export class BytecodeBuilder {
  private readonly constants: Constant[] = [];
  private readonly constantKeys = new Map<string, number>();
  private readonly functions: FunctionState[] = [];
  private current: FunctionState | null = null;
  /** 最后发射的逻辑 Opcode，供窥孔优化（如 RETURN_CONST / RETURN_LOCAL 合并）使用。 */
  private lastEmittedOp: Opcode | undefined = undefined;
  /** 最后发射指令的首个操作数，供窥孔优化使用。 */
  private lastEmittedOperand: number | undefined = undefined;
  /** 跳转表常量池回填记录：标签偏移在 relaxShortJumps 之后才确定。 */
  private readonly switchTablePatches: Array<{
    readonly functionId: number;
    readonly constIndex: number;
    readonly min: number;
    readonly labels: string[];
  }> = [];

  constructor(
    private readonly targetWidth: TargetWidth = 4,
    private readonly operandWidth: OperandWidth = 2,
  ) {}

  /** 加入常量池（按值去重），返回常量索引。 */
  addConstant(value: Constant): number {
    const key = constantKey(value);
    const existing = this.constantKeys.get(key);
    if (existing !== undefined) return existing;
    const index = this.constants.length;
    this.constants.push(value);
    this.constantKeys.set(key, index);
    return index;
  }

  beginFunction(options: BeginFunctionOptions = {}): this {
    const paramCount = options.paramCount ?? 0;
    this.current = {
      nameIndex:
        options.name !== undefined ? this.addConstant(options.name) : NO_NAME,
      paramCount,
      length: options.length ?? paramCount,
      localCount: options.localCount ?? paramCount,
      code: [],
      labels: new Map(),
      fixups: [],
      exceptions: [],
      flags: options.flags ?? 0,
      bodyOffset: 0,
      suppressReturnFusion: options.suppressReturnFusion === true,
    };
    // 函数边界重置窥孔状态，避免跨函数误合并。
    this.lastEmittedOp = undefined;
    this.lastEmittedOperand = undefined;
    return this;
  }

  /** 设置当前函数的 bodyOffset（prologue 之后的字节偏移）。 */
  setBodyOffset(offset: number): this {
    if (this.current) this.current.bodyOffset = offset;
    return this;
  }

  /** 当前正在构建的函数的代码长度（字节）。 */
  get currentFunctionLength(): number {
    return this.current ? this.current.code.length : 0;
  }

  /** 追加一条异常表项（区间 [start, end) 由 handler 处理）。 */
  addException(
    start: number,
    end: number,
    handler: number,
    kind: "catch" | "finally" = "catch",
  ): this {
    this.fn().exceptions.push({ start, end, handler, kind });
    return this;
  }

  endFunction(): this {
    if (!this.current) throw new Error("no function is being built");
    this.functions.push(this.current);
    this.current = null;
    return this;
  }

  /** 获取最后发射的逻辑 Opcode，用于窥孔优化。 */
  getLastOp(): Opcode | undefined {
    return this.lastEmittedOp;
  }

  /** 获取最后发射指令的首个操作数，用于窥孔优化。 */
  getLastOperand(): number | undefined {
    return this.lastEmittedOperand;
  }

  private fn(): FunctionState {
    if (!this.current) throw new Error("call beginFunction() first");
    return this.current;
  }

  private emit(op: Opcode): void {
    this.lastEmittedOp = op;
    this.lastEmittedOperand = undefined;
    this.fn().code.push(op & 0xff, (op >>> 8) & 0xff);
  }

  private emitOperand(value: number): void {
    if (this.lastEmittedOperand === undefined) {
      this.lastEmittedOperand = value;
    }
    if (this.operandWidth === 1) {
      if ((value & ~0xff) !== 0) {
        throw new OperandOverflowError(value);
      }
      this.fn().code.push(value & 0xff);
      return;
    }
    const v = value & 0xffff;
    this.fn().code.push(v & 0xff, (v >>> 8) & 0xff);
  }

  /** 跳转目标为绝对偏移；宽度由 `targetWidth` 决定（u16 或 u32）。 */
  private emitTarget(value: number): void {
    const fn = this.fn();
    if (this.targetWidth === 2) {
      fn.code.push(value & 0xff, (value >>> 8) & 0xff);
    } else {
      const v = value >>> 0;
      fn.code.push(
        v & 0xff,
        (v >>> 8) & 0xff,
        (v >>> 16) & 0xff,
        (v >>> 24) & 0xff,
      );
    }
  }

  /** 构造器函数编号固定 4 字节（NO_NAME 哨兵需要 32 位）。 */
  private emitCtor(value: number): void {
    const v = value >>> 0;
    this.fn().code.push(
      v & 0xff,
      (v >>> 8) & 0xff,
      (v >>> 16) & 0xff,
      (v >>> 24) & 0xff,
    );
  }

  private emitJump(op: Opcode, label: string): void {
    this.emit(op);
    const fn = this.fn();
    fn.fixups.push({ pos: fn.code.length, label });
    this.emitTarget(0); // 先占位，build() 时回填绝对偏移
  }

  /** 短跳转：i8 相对偏移占位；越界时由 build() 的松弛升格为长跳转。 */
  private emitJumpShort(op: Opcode, longOp: Opcode, label: string): void {
    this.emit(op);
    const fn = this.fn();
    fn.fixups.push({ pos: fn.code.length, label, short: true, longOp });
    fn.code.push(0); // 占位 1 字节，build() 时回填相对偏移
  }

  // —— 指令发射方法 ——
  pushConst(value: Constant): this {
    this.emit(OP.PUSH_CONST);
    this.emitOperand(this.addConstant(value));
    return this;
  }
  pushUndefined(): this {
    this.emit(OP.PUSH_UNDEFINED);
    return this;
  }
  loadLocal(slot: number): this {
    this.emit(OP.LOAD_LOCAL);
    this.emitOperand(slot);
    return this;
  }
  storeLocal(slot: number): this {
    this.emit(OP.STORE_LOCAL);
    this.emitOperand(slot);
    return this;
  }
  // ── 累加器（Acc）指令 —— 已移除 ──
  // 以下指令已移除，编译器不再发射，改用 *LocalToAccAndStore / *ConstToAccAndStore
  // 超级指令替代。
  // loadConstToAcc / loadLocalToAcc / storeAccToLocal / addToAcc* / subToAcc* /
  // mulToAcc* / divToAcc* / modToAcc* / pushAcc / popToAcc / returnAcc 均已移除。

  /** 累加器 OP 局部槽：`acc OP= local[slot]`，不改栈。 */
  emitAccToAccLocal(op: Opcode, slot: number): this {
    this.emit(op);
    this.emitOperand(slot);
    return this;
  }
  /** 累加器 OP 常量：`acc OP= constants[k]`，不改栈。 */
  emitAccToAccConst(op: Opcode, constIndex: number): this {
    this.emit(op);
    this.emitOperand(constIndex);
    return this;
  }
  /** 空值合并选择：栈 [left, right] → [left ?? right]。 */
  nullishSelect(): this {
    this.emit(OP.NULLISH_SELECT);
    return this;
  }
  /** 栈顶位与常量：`stack[top] &= constants[k]`。 */
  bitAndConst(constIndex: number): this {
    this.emit(OP.BITWISE_AND_CONST);
    this.emitOperand(constIndex);
    return this;
  }
  /** 栈顶位或常量：`stack[top] |= constants[k]`。 */
  bitOrConst(constIndex: number): this {
    this.emit(OP.BITWISE_OR_CONST);
    this.emitOperand(constIndex);
    return this;
  }
  /** 栈顶位异或常量：`stack[top] ^= constants[k]`。 */
  bitXorConst(constIndex: number): this {
    this.emit(OP.BITWISE_XOR_CONST);
    this.emitOperand(constIndex);
    return this;
  }
  shlConst(constIndex: number): this {
    this.emit(OP.SHIFT_LEFT_CONST);
    this.emitOperand(constIndex);
    return this;
  }
  shrConst(constIndex: number): this {
    this.emit(OP.SHIFT_RIGHT_CONST);
    this.emitOperand(constIndex);
    return this;
  }
  ushrConst(constIndex: number): this {
    this.emit(OP.SHIFT_RIGHT_UNSIGNED_CONST);
    this.emitOperand(constIndex);
    return this;
  }

  // ── 超级指令（Super-instructions） ──
  // 将高频指令序列合并为单条指令，减少 switch 分发开销。

  /**
   * 位运算链：执行常量池中编译期编排好的位运算计划。
   *
   * `planIndex` 指向计划字符串常量；计划内容由 `bitwise-chain.ts` 生成，
   * 语义等价于被替代的一整段 load / 位运算 / store 指令序列。
   */
  bitwiseChain(planIndex: number): this {
    this.emit(OP.BITWISE_CHAIN);
    this.emitOperand(planIndex);
    return this;
  }

  /**
   * 循环计划：执行常量池中编译期编排好的整段循环。
   *
   * `planIndex` 指向计划字符串常量；计划内容由 IR 的 `loop-plan` 指令生成，
   * 语义等价于被替代的循环头条件 + 循环步指令序列。
   */
  loopPlan(planIndex: number): this {
    this.emit(OP.LOOP_PLAN);
    this.emitOperand(planIndex);
    return this;
  }

  /** 自递归内联守卫：栈顶被调用者是否仍是入口函数句柄，压入布尔值。 */
  guardSelfCallee(): this {
    this.emit(OP.GUARD_SELF_CALLEE);
    return this;
  }

  /** 栈顶常量键读取并保留接收者：`[obj]` → `[obj, obj[key]]`。 */
  dupGetPropConst(key: Constant): this {
    this.emit(OP.DUP_GET_PROPERTY_CONST);
    this.emitOperand(this.addConstant(key));
    return this;
  }

  /** 零实参方法调用：`[receiver]` → `[receiver[key]()]`。 */
  callMethodConst(key: Constant): this {
    this.emit(OP.CALL_METHOD_CONST);
    this.emitOperand(this.addConstant(key));
    return this;
  }

  /** 超级指令：`acc = constants[k]; local[slot] = acc`（将多条基础指令合并为单条超级指令）。 */
  loadConstToAccAndStore(slot: number, constIndex: number): this {
    this.emit(OP.LOAD_CONST_TO_ACC_AND_STORE);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /** 超级指令：`acc = local[a]; acc OP= local[b]; local[a] = acc`（将多条基础指令合并为单条超级指令）。 */
  addLocalToAccAndStore(slotA: number, slotB: number): this {
    this.emit(OP.ADD_LOCAL_TO_ACC_AND_STORE);
    this.emitOperand(slotA);
    this.emitOperand(slotB);
    return this;
  }
  subLocalToAccAndStore(slotA: number, slotB: number): this {
    this.emit(OP.SUB_LOCAL_TO_ACC_AND_STORE);
    this.emitOperand(slotA);
    this.emitOperand(slotB);
    return this;
  }
  mulLocalToAccAndStore(slotA: number, slotB: number): this {
    this.emit(OP.MUL_LOCAL_TO_ACC_AND_STORE);
    this.emitOperand(slotA);
    this.emitOperand(slotB);
    return this;
  }
  divLocalToAccAndStore(slotA: number, slotB: number): this {
    this.emit(OP.DIV_LOCAL_TO_ACC_AND_STORE);
    this.emitOperand(slotA);
    this.emitOperand(slotB);
    return this;
  }
  modLocalToAccAndStore(slotA: number, slotB: number): this {
    this.emit(OP.MOD_LOCAL_TO_ACC_AND_STORE);
    this.emitOperand(slotA);
    this.emitOperand(slotB);
    return this;
  }
  /** 超级指令：`acc = local[slot]; acc OP= constants[k]; local[slot] = acc`（将多条基础指令合并为单条超级指令）。 */
  addConstToAccAndStore(slot: number, constIndex: number): this {
    this.emit(OP.ADD_CONST_TO_ACC_AND_STORE);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  subConstToAccAndStore(slot: number, constIndex: number): this {
    this.emit(OP.SUB_CONST_TO_ACC_AND_STORE);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  mulConstToAccAndStore(slot: number, constIndex: number): this {
    this.emit(OP.MUL_CONST_TO_ACC_AND_STORE);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  divConstToAccAndStore(slot: number, constIndex: number): this {
    this.emit(OP.DIV_CONST_TO_ACC_AND_STORE);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  modConstToAccAndStore(slot: number, constIndex: number): this {
    this.emit(OP.MOD_CONST_TO_ACC_AND_STORE);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }

  /** 从栈顶对象读常量键属性并写入局部槽：`slot = stack[top].value[key]`（`get-property-const; store-local` 的融合形式）。 */
  getPropConstLocal(slot: number, constIndex: number): this {
    this.emit(OP.GET_PROPERTY_CONST_LOCAL);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /** 从局部槽位读常量键属性并写入另一个局部槽：`target = source.value[key]`（`load-local; get-property-const; store-local` 的融合形式）。 */
  getPropLocalConstStore(
    target: number,
    source: number,
    constIndex: number,
  ): this {
    this.emit(OP.GET_PROPERTY_LOCAL_CONST_STORE);
    this.emitOperand(target);
    this.emitOperand(source);
    this.emitOperand(constIndex);
    return this;
  }
  loadGlobal(name: string): this {
    this.emit(OP.LOAD_GLOBAL);
    this.emitOperand(this.addConstant(name));
    return this;
  }
  /** 读取内建 Symbol 的 well-known 属性；操作数为属性名常量索引。 */
  loadWellKnownSymbol(name: string): this {
    this.emit(OP.LOAD_WELL_KNOWN_SYMBOL);
    this.emitOperand(this.addConstant(name));
    return this;
  }
  /** `using` 空 dispose 折叠守卫：压入全局 Symbol.dispose 是否保持内建。 */
  isIntrinsicSymbolDispose(): this {
    this.emit(OP.IS_INTRINSIC_SYMBOL_DISPOSE);
    return this;
  }
  /** 循环不变量 BigInt 调用外提守卫与缓存：参数槽 → 目标槽，压入布尔值。 */
  cacheBigintCall(bindingSlot: number, targetSlot: number): this {
    this.emit(OP.CACHE_BIGINT_CALL);
    this.emitOperand(bindingSlot);
    this.emitOperand(targetSlot);
    return this;
  }
  /**
   * 读取模块入口函数自身：无全局词法遮蔽时运行时直接给出入口函数句柄，
   * 否则按 `LOAD_GLOBAL` 语义回退；操作数为空，名字从根函数元数据回读。
   */
  loadEntryFunc(): this {
    this.emit(OP.LOAD_ENTRY_FUNC);
    return this;
  }
  declareGlobalVar(name: string): this {
    this.emit(OP.DECLARE_GLOBAL_VAR);
    this.emitOperand(this.addConstant(name));
    return this;
  }
  /** 全局代码顶层词法声明：名字常量索引 + 槽位（复用 depth-index 编码）。 */
  declareGlobalLex(name: string, slot: number): this {
    this.emit(OP.DECLARE_GLOBAL_LEXICAL);
    this.emitOperand(this.addConstant(name));
    this.emitOperand(slot);
    return this;
  }
  /** CopyDataProperties：弹出 count 个排除键与源对象，压入新对象。 */
  copyDataExcluded(count: number): this {
    this.emit(OP.COPY_DATA_PROPERTIES_EXCLUDED);
    this.emitOperand(count);
    return this;
  }
  setGlobalVar(name: string): this {
    this.emit(OP.SET_GLOBAL_VAR);
    this.emitOperand(this.addConstant(name));
    return this;
  }
  resolveGlobal(name: string): this {
    this.emit(OP.RESOLVE_GLOBAL);
    this.emitOperand(this.addConstant(name));
    return this;
  }
  deleteGlobal(name: string): this {
    this.emit(OP.DELETE_GLOBAL);
    this.emitOperand(this.addConstant(name));
    return this;
  }
  setGlobalRef(name: string): this {
    this.emit(OP.SET_GLOBAL_REFERENCE);
    this.emitOperand(this.addConstant(name));
    return this;
  }
  setProtoLiteral(): this {
    this.emit(OP.SET_PROTOTYPE_LITERAL);
    return this;
  }
  getProp(): this {
    this.emit(OP.GET_PROPERTY);
    return this;
  }
  getPropConst(key: Constant): this {
    this.emit(OP.GET_PROPERTY_CONST);
    this.emitOperand(this.addConstant(key));
    return this;
  }
  /** 从局部槽位读常量键属性：`[op][slot][keyIndex]`。 */
  getPropLocalConst(slot: number, keyIndex: number): this {
    this.emit(OP.GET_PROPERTY_LOCAL_CONST);
    this.emitOperand(slot);
    this.emitOperand(keyIndex);
    return this;
  }
  /** 可选中属性读取：`target = source == null ? undefined : source[key]`。 */
  optionalGetPropLocalConst(
    target: number,
    source: number,
    keyIndex: number,
  ): this {
    this.emit(OP.OPTIONAL_GET_PROPERTY_CONST);
    this.emitOperand(target);
    this.emitOperand(source);
    this.emitOperand(keyIndex);
    return this;
  }
  /** 空值合并常量选择：`slot = slot == null ? constants[k] : slot`。 */
  nullishSelectLocal(slot: number, constIndex: number): this {
    this.emit(OP.NULLISH_SELECT_LOCAL);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /** 动态键属性读取：`obj[key]`，无栈效应变化（压入属性值）。 */
  getPropLocalDynamic(slot: number, keyIndex: number): this {
    this.emit(OP.GET_PROPERTY_LOCAL_DYNAMIC);
    this.emitOperand(slot);
    this.emitOperand(keyIndex);
    return this;
  }
  /** 属性链两级常量键读取（局部接收者）：`[op][slot][key1][key2]`。 */
  getPropLocalConstChain(
    slot: number,
    firstKeyIndex: number,
    secondKeyIndex: number,
  ): this {
    this.emit(OP.GET_PROPERTY_LOCAL_CONST_CHAIN);
    this.emitOperand(slot);
    this.emitOperand(firstKeyIndex);
    this.emitOperand(secondKeyIndex);
    return this;
  }
  /** 属性链两级读取（动态键 + 常量键）：`[op][obj][key][key2]`。 */
  getPropLocalDynamicConst(
    objSlot: number,
    keySlot: number,
    constKeyIndex: number,
  ): this {
    this.emit(OP.GET_PROPERTY_LOCAL_DYNAMIC_CONST);
    this.emitOperand(objSlot);
    this.emitOperand(keySlot);
    this.emitOperand(constKeyIndex);
    return this;
  }
  /** 属性链两级常量键读取（栈顶接收者）：`[op][key1][key2]`。 */
  getPropConstChain(firstKeyIndex: number, secondKeyIndex: number): this {
    this.emit(OP.GET_PROPERTY_CONST_CHAIN);
    this.emitOperand(firstKeyIndex);
    this.emitOperand(secondKeyIndex);
    return this;
  }
  /** 槽位属性链 + 索引读取：`base[key][index]`，压入结果。 */
  getPropLocalConstIndex(
    baseSlot: number,
    indexSlot: number,
    keyIndex: number,
  ): this {
    this.emit(OP.GET_PROPERTY_LOCAL_CONST_INDEX);
    this.emitOperand(baseSlot);
    this.emitOperand(indexSlot);
    this.emitOperand(keyIndex);
    return this;
  }
  /** 栈顶属性链 + 索引读取：`[base] → [base[key][index]]`。 */
  getPropConstIndex(indexSlot: number, keyIndex: number): this {
    this.emit(OP.GET_PROPERTY_CONST_INDEX);
    this.emitOperand(indexSlot);
    this.emitOperand(keyIndex);
    return this;
  }
  /** 双层动态键索引读取：`base[key][index]`，压入结果。 */
  getPropLocalDynamicIndex(
    baseSlot: number,
    keySlot: number,
    indexSlot: number,
  ): this {
    this.emit(OP.GET_PROPERTY_LOCAL_DYNAMIC_INDEX);
    this.emitOperand(baseSlot);
    this.emitOperand(keySlot);
    this.emitOperand(indexSlot);
    return this;
  }
  /** 索引链读取：`base[keyBase[keyIndex]]`，压入结果。 */
  getPropLocalIndexChain(
    baseSlot: number,
    keyBaseSlot: number,
    keyIndexSlot: number,
  ): this {
    this.emit(OP.GET_PROPERTY_LOCAL_INDEX_CHAIN);
    this.emitOperand(baseSlot);
    this.emitOperand(keyBaseSlot);
    this.emitOperand(keyIndexSlot);
    return this;
  }
  /** 属性链两级常量键比较 + 为假短跳转：`first < base[key1][key2]`（或 `<=`）。 */
  cmpLocalPropChainShort(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    base: number,
    firstKeyIndex: number,
    secondKeyIndex: number,
    label: string,
  ): this {
    return this.emitBranchSlot2Const2Short(
      shortOp,
      longOp,
      first,
      base,
      firstKeyIndex,
      secondKeyIndex,
      label,
    );
  }
  /** 回边属性链比较（自增 + 比较 + 为真短跳转）。 */
  incCmpLocalPropChainShort(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    base: number,
    firstKeyIndex: number,
    secondKeyIndex: number,
    label: string,
  ): this {
    return this.emitBranchSlot2Const2Short(
      shortOp,
      longOp,
      first,
      base,
      firstKeyIndex,
      secondKeyIndex,
      label,
    );
  }
  /** 动态键属性与 undefined 严格比较 + 为假短跳转。 */
  cmpDynamicUndefinedShort(
    shortOp: Opcode,
    longOp: Opcode,
    base: number,
    key: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(base);
    this.emitOperand(key);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /** 动态键属性与局部槽严格不等比较 + 为假短跳转。 */
  cmpDynamicLocalShort(
    shortOp: Opcode,
    longOp: Opcode,
    base: number,
    key: number,
    other: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(base);
    this.emitOperand(key);
    this.emitOperand(other);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /** 两个槽位 + 两个常量键 + 短跳转的公共发射实现。 */
  private emitBranchSlot2Const2Short(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    second: number,
    firstKeyIndex: number,
    secondKeyIndex: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(first);
    this.emitOperand(second);
    this.emitOperand(firstKeyIndex);
    this.emitOperand(secondKeyIndex);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  copyLocal(source: number, target: number): this {
    this.emit(OP.COPY_LOCAL);
    this.emitOperand(source);
    this.emitOperand(target);
    return this;
  }
  loadLocal2(first: number, second: number): this {
    this.emit(OP.LOAD_LOCAL_PAIR);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  /**
   * 比较两个槽位，结果为假时短跳转：`[op][first][second][rel i8]`。
   *
   * 短跳转的 fixup 记在两个槽位操作数之后，因此必须显式告诉升格逻辑哪一个是
   * opcode 字节（`opcodePos`），否则会把第二个槽位当成 opcode 改写。
   */
  cmpLocalsShort(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    second: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(first);
    this.emitOperand(second);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0); // 占位 1 字节，build() 时回填相对偏移
    return this;
  }
  /**
   * 槽位与常量比较 + 为假短跳转：`[op][slot][constIndex][rel i8]`。
   *
   * 字节形状与 cmpLocalsShort 相同（两个 u16 操作数后跟 i8），但第二个操作数是
   * 常量池下标；越界时由 build() 按 opcodePos 升格为长跳转。
   */
  cmpLocalConstShort(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    constIndex: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(first);
    this.emitOperand(constIndex);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0); // 占位 1 字节，build() 时回填相对偏移
    return this;
  }
  /**
   * 属性比较 + 为假短跳转：`[op][first][second][keyIndex][rel i8]`。
   * 与 cmpLocalsShort 一样显式给出 opcodePos（操作数有三个）。
   */
  cmpLocalPropShort(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    second: number,
    keyIndex: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(first);
    this.emitOperand(second);
    this.emitOperand(keyIndex);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /**
   * 循环步超级指令（短跳转）：
   * `[op][target][base][index][keyIndex][rel i8]`。
   *
   * 语义：`target += base[index]; index += 1; if (index < base[key]) loop`。
   * 操作数有四个（三槽 + 常量），越界时由 build() 按 opcodePos 升格为长跳转。
   */
  accumIndexLoopStepShort(
    shortOp: Opcode,
    longOp: Opcode,
    target: number,
    base: number,
    index: number,
    keyIndex: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(target);
    this.emitOperand(base);
    this.emitOperand(index);
    this.emitOperand(keyIndex);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /**
   * 本地循环步超级指令（短跳转）：
   * `[op][accTarget][first][index][bound][rel i8]`。
   *
   * 语义：`accTarget += first [或 first * index]; index += 1;
   * if (index < bound) jump label`。越界时由 build() 按 opcodePos 升格为长跳转。
   */
  accumLocalLoopStepShort(
    shortOp: Opcode,
    longOp: Opcode,
    accTarget: number,
    first: number,
    index: number,
    bound: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(accTarget);
    this.emitOperand(first);
    this.emitOperand(index);
    this.emitOperand(bound);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /**
   * 常量上界本地循环步（短跳转）：
   * `[op][accTarget][first][index][constIndex][rel i8]`。
   *
   * 语义：`accTarget += first; index += 1;
   * if (index < constants[constIndex]) jump label`。
   */
  accumLocalConstLoopStepShort(
    shortOp: Opcode,
    longOp: Opcode,
    accTarget: number,
    first: number,
    index: number,
    constIndex: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(accTarget);
    this.emitOperand(first);
    this.emitOperand(index);
    this.emitOperand(constIndex);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /**
   * 循环条件（索引属性版）短跳转：
   * `[op][first][base][index][keyIndex][rel i8]`。
   */
  cmpLocalIndexPropShort(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    base: number,
    index: number,
    keyIndex: number,
    label: string,
  ): this {
    return this.emitBranchSlot3ConstShort(
      shortOp,
      longOp,
      first,
      base,
      index,
      keyIndex,
      label,
    );
  }
  /** 索引属性与常量比较短跳转：`[op][base][index][key][constIndex][rel i8]`。 */
  cmpIndexPropConstShort(
    shortOp: Opcode,
    longOp: Opcode,
    base: number,
    index: number,
    key: number,
    constIndex: number,
    label: string,
  ): this {
    return this.emitBranchSlot3ConstShort(
      shortOp,
      longOp,
      base,
      index,
      key,
      constIndex,
      label,
    );
  }
  /** 索引属性与局部槽比较短跳转：`[op][base][index][key][other][rel i8]`。 */
  cmpIndexPropLocalShort(
    shortOp: Opcode,
    longOp: Opcode,
    base: number,
    index: number,
    key: number,
    other: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(base);
    this.emitOperand(index);
    this.emitOperand(key);
    this.emitOperand(other);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /** `typeof base[key] === const` 短跳转：`[op][base][key][constIndex][rel i8]`。 */
  typeofPropertyEqConstShort(
    shortOp: Opcode,
    longOp: Opcode,
    base: number,
    key: number,
    constIndex: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(base);
    this.emitOperand(key);
    this.emitOperand(constIndex);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /** 三个槽 + 常量 + 短跳转的公共发射实现。 */
  private emitBranchSlot3ConstShort(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    second: number,
    third: number,
    constIndex: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(first);
    this.emitOperand(second);
    this.emitOperand(third);
    this.emitOperand(constIndex);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /** for-in 步进短跳转：`[op][obj][keys][index][key][rel i8]`。 */
  forInStepShort(
    shortOp: Opcode,
    longOp: Opcode,
    obj: number,
    keys: number,
    index: number,
    key: number,
    label: string,
  ): this {
    return this.cmpIndexPropLocalShort(
      shortOp,
      longOp,
      obj,
      keys,
      index,
      key,
      label,
    );
  }
  addLocals(first: number, second: number): this {
    this.emit(OP.ADD_LOCALS);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  subLocals(first: number, second: number): this {
    this.emit(OP.SUB_LOCALS);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  mulLocals(first: number, second: number): this {
    this.emit(OP.MUL_LOCALS);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  divLocals(first: number, second: number): this {
    this.emit(OP.DIV_LOCALS);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  modLocals(first: number, second: number): this {
    this.emit(OP.MOD_LOCALS);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  setProp(): this {
    this.emit(OP.SET_PROPERTY);
    return this;
  }
  dup(): this {
    this.emit(OP.DUP);
    return this;
  }
  pop(): this {
    this.emit(OP.POP);
    return this;
  }
  add(): this {
    this.emit(OP.ADD);
    return this;
  }
  sub(): this {
    this.emit(OP.SUB);
    return this;
  }
  mul(): this {
    this.emit(OP.MUL);
    return this;
  }
  exp(): this {
    this.emit(OP.EXP);
    return this;
  }
  toNumber(): this {
    this.emit(OP.TO_NUMBER);
    return this;
  }
  toPropertyKey(): this {
    this.emit(OP.TO_PROPERTY_KEY);
    return this;
  }
  /** 栈 [base, key] → [propertyKey]：base 为空时抛 TypeError。 */
  prepareRefKey(): this {
    this.emit(OP.PREPARE_REFERENCE_KEY);
    return this;
  }
  toNumeric(): this {
    this.emit(OP.TO_NUMERIC);
    return this;
  }
  updateNumeric(delta: 1 | -1): this {
    this.emit(delta === 1 ? OP.INCREMENT_NUMERIC : OP.DECREMENT_NUMERIC);
    return this;
  }
  /** 结果被丢弃的槽位自增/自减（`for (…; i++)` 的融合形式）。 */
  incLocal(slot: number, delta: 1 | -1): this {
    this.emit(delta === 1 ? OP.INCREMENT_LOCAL : OP.DECREMENT_LOCAL);
    this.emitOperand(slot);
    return this;
  }
  /** 累加：`first = first op second`（`*-locals; store-local` 的融合形式）。 */
  accumLocals(op: Opcode, first: number, second: number): this {
    this.emit(op);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  /** 索引累加：`target = target op base[index]`（三槽操作数）。 */
  accumLocalIndex(
    op: Opcode,
    target: number,
    base: number,
    index: number,
  ): this {
    this.emit(op);
    this.emitOperand(target);
    this.emitOperand(base);
    this.emitOperand(index);
    return this;
  }
  /** 属性累加：`target = target op base[key]`（两槽 + 常量键）。 */
  accumLocalProp(
    op: Opcode,
    target: number,
    base: number,
    keyIndex: number,
  ): this {
    this.emit(op);
    this.emitOperand(target);
    this.emitOperand(base);
    this.emitOperand(keyIndex);
    return this;
  }
  /** 属性索引链累加：`target = target op base[key][index]`（三槽 + 常量键）。 */
  accumLocalPropIndex(
    op: Opcode,
    target: number,
    base: number,
    index: number,
    keyIndex: number,
  ): this {
    this.emit(op);
    this.emitOperand(target);
    this.emitOperand(base);
    this.emitOperand(index);
    this.emitOperand(keyIndex);
    return this;
  }
  /** 双重索引累加：`target = target op base[index1][index2]`（四槽）。 */
  accumLocalDoubleIndex(
    op: Opcode,
    target: number,
    base: number,
    firstIndex: number,
    secondIndex: number,
  ): this {
    this.emit(op);
    this.emitOperand(target);
    this.emitOperand(base);
    this.emitOperand(firstIndex);
    this.emitOperand(secondIndex);
    return this;
  }
  /** 索引元素累加乘法：`target = target + first * second`（三槽操作数）。 */
  accumLocalMul(target: number, first: number, second: number): this {
    this.emit(OP.ADD_ACCUMULATE_MUL_LOCAL);
    this.emitOperand(target);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  /** 常量乘法累加：`target = target + first * constants[k]`（两槽 + 常量）。 */
  accumLocalMulConst(target: number, first: number, constIndex: number): this {
    this.emit(OP.ADD_ACCUMULATE_MUL_CONST_LOCAL);
    this.emitOperand(target);
    this.emitOperand(first);
    this.emitOperand(constIndex);
    return this;
  }
  /** 上值累加：`upvalue[depth][binding] += local`（depth + 上值槽 + 局部槽）。 */
  accumUpvalueLocal(
    depth: number,
    binding: number,
    source: number,
    op: "+" | "-" | "*" | "/" | "%" = "+",
  ): this {
    const opcode = UPVALUE_LOCAL_OPCODE[op];
    this.emit(opcode);
    this.emitOperand(depth);
    this.emitOperand(binding);
    this.emitOperand(source);
    return this;
  }
  /** 上值间复合赋值：`upvalue[depth][binding] op= upvalue[depth][source]`。 */
  accumUpvalueUp(
    depth: number,
    binding: number,
    source: number,
    op: "+" | "-" | "*" | "/" | "%" = "+",
  ): this {
    const opcode = UPVALUE_UPVALUE_OPCODE[op];
    this.emit(opcode);
    this.emitOperand(depth);
    this.emitOperand(binding);
    this.emitOperand(source);
    return this;
  }
  /** 槽位属性写入：`obj[key] = value`（三槽操作数，无栈效应）。 */
  setPropertyLocal(obj: number, key: number, value: number): this {
    this.emit(OP.SET_PROPERTY_LOCAL);
    this.emitOperand(obj);
    this.emitOperand(key);
    this.emitOperand(value);
    return this;
  }
  /** 常量键属性写入：`obj[constants[k]] = value`（obj / value 槽 + 常量指向，无栈效应）。 */
  setPropertyLocalConst(obj: number, value: number, constIndex: number): this {
    this.emit(OP.SET_PROPERTY_CONST_LOCAL);
    this.emitOperand(obj);
    this.emitOperand(value);
    this.emitOperand(constIndex);
    return this;
  }
  /** 常量键值属性写入：`obj[keyConst] = valueConst`（obj 槽 + 两个常量，无栈效应）。 */
  setPropertyConst2Local(
    obj: number,
    keyConstIndex: number,
    valueConstIndex: number,
  ): this {
    this.emit(OP.SET_PROPERTY_CONST2_LOCAL);
    this.emitOperand(obj);
    this.emitOperand(keyConstIndex);
    this.emitOperand(valueConstIndex);
    return this;
  }
  /** 常量键对象字面量：键列表以 JSON 字符串存在常量池，弹出 count 个值构造对象。 */
  makeObjectKeys(constIndex: number): this {
    this.emit(OP.MAKE_OBJECT_KEYS);
    this.emitOperand(constIndex);
    return this;
  }
  /** 槽位属性复合赋值：`result = obj[key] op source; obj[key] = result`（四槽操作数）。 */
  propAccumLocal(
    opcode: Opcode,
    obj: number,
    key: number,
    source: number,
    result: number,
  ): this {
    this.emit(opcode);
    this.emitOperand(obj);
    this.emitOperand(key);
    this.emitOperand(source);
    this.emitOperand(result);
    return this;
  }
  /** 槽位属性常量复合赋值：`result = obj[key] op constants[k]; obj[key] = result`。 */
  propAccumConstLocal(
    opcode: Opcode,
    obj: number,
    key: number,
    result: number,
    constIndex: number,
  ): this {
    this.emit(opcode);
    this.emitOperand(obj);
    this.emitOperand(key);
    this.emitOperand(result);
    this.emitOperand(constIndex);
    return this;
  }
  loadTemplateCache(site: number): this {
    this.emit(OP.LOAD_TEMPLATE_CACHE);
    this.emitOperand(this.addConstant(site));
    return this;
  }
  storeTemplateCache(site: number): this {
    this.emit(OP.STORE_TEMPLATE_CACHE);
    this.emitOperand(this.addConstant(site));
    return this;
  }
  makeTemplateObject(): this {
    this.emit(OP.MAKE_TEMPLATE_OBJECT);
    return this;
  }
  loadLocalOptional(slot: number): this {
    this.emit(OP.LOAD_LOCAL_OPTIONAL);
    this.emitOperand(slot);
    return this;
  }
  defineField(): this {
    this.emit(OP.DEFINE_FIELD);
    return this;
  }
  setHandleBrand(): this {
    this.emit(OP.SET_HANDLE_BRAND);
    return this;
  }
  initBrand(): this {
    this.emit(OP.INIT_BRAND);
    return this;
  }
  brandCheck(isStatic: boolean): this {
    this.emit(OP.BRAND_CHECK);
    this.emitOperand(isStatic ? 1 : 0);
    return this;
  }
  div(): this {
    this.emit(OP.DIV);
    return this;
  }
  mod(): this {
    this.emit(OP.MOD);
    return this;
  }
  strictEq(): this {
    this.emit(OP.EQUAL_STRICT);
    return this;
  }
  strictNeq(): this {
    this.emit(OP.NOT_EQUAL_STRICT);
    return this;
  }
  eq(): this {
    this.emit(OP.EQUAL_LOOSE);
    return this;
  }
  neq(): this {
    this.emit(OP.NOT_EQUAL_LOOSE);
    return this;
  }
  lt(): this {
    this.emit(OP.LESS_THAN);
    return this;
  }
  gt(): this {
    this.emit(OP.GREATER_THAN);
    return this;
  }
  lte(): this {
    this.emit(OP.LESS_EQUAL);
    return this;
  }
  gte(): this {
    this.emit(OP.GREATER_EQUAL);
    return this;
  }
  loadThis(): this {
    this.emit(OP.LOAD_THIS);
    return this;
  }
  newObject(): this {
    this.emit(OP.NEW_OBJECT);
    return this;
  }
  newArray(length: number): this {
    this.emit(OP.NEW_ARRAY);
    this.emitOperand(length);
    return this;
  }

  /** 由栈顶 count 个值构造数组。 */
  makeArray(count: number): this {
    this.emit(OP.MAKE_ARRAY);
    this.emitOperand(count);
    return this;
  }

  /** 由栈顶 count 对 key/value 构造对象。 */
  makeObject(count: number): this {
    this.emit(OP.MAKE_OBJECT);
    this.emitOperand(count);
    return this;
  }

  /** 以固定数据属性描述符写入栈顶 [obj, key, value]。 */
  defineDataProperty(): this {
    this.emit(OP.DEFINE_DATA_PROPERTY);
    return this;
  }

  /** 类方法安装：栈 [target, key, value] → []，不可枚举 / 可写 / 可配置。 */
  defineClassMethod(): this {
    this.emit(OP.DEFINE_CLASS_METHOD);
    return this;
  }

  /** 类 getter 安装：栈 [target, key, value] → []，不可枚举 / 可配置。 */
  defineClassGetter(): this {
    this.emit(OP.DEFINE_CLASS_GETTER);
    return this;
  }

  /** 类 setter 安装：栈 [target, key, value] → []，不可枚举 / 可配置。 */
  defineClassSetter(): this {
    this.emit(OP.DEFINE_CLASS_SETTER);
    return this;
  }

  /** 类原型 constructor 占位安装：栈 [target] → []。 */
  defineClassConstructor(): this {
    this.emit(OP.DEFINE_CLASS_CONSTRUCTOR);
    return this;
  }

  /** 以 arr.length 为键将栈顶值追加到数组：[arr, value] → [arr]。 */
  arrayPush(): this {
    this.emit(OP.ARRAY_PUSH);
    return this;
  }

  /** 设置栈顶函数句柄的 name：[fn] → [fn]，key 为常量池中的字符串。 */
  setFunctionName(key: Constant): this {
    this.emit(OP.SET_FUNCTION_NAME);
    this.emitOperand(this.addConstant(key));
    return this;
  }
  /** 由键槽位推导函数名并设置到栈顶函数句柄：操作数 slot + 前缀码。 */
  setFunctionNameKey(slot: number, prefix: number): this {
    this.emit(OP.SET_FUNCTION_NAME_KEY);
    this.emitOperand(slot);
    this.emitOperand(prefix);
    return this;
  }
  /** 对象展开：弹出 [target, source]，把 source 的自有可枚举属性复制进 target。 */
  copyDataTo(): this {
    this.emit(OP.COPY_DATA_PROPERTIES_TO);
    return this;
  }
  /** 新建空裸数组（原型链截断，写入元素不触发原型数字属性）。 */
  newBareArray(): this {
    this.emit(OP.NEW_BARE_ARRAY);
    return this;
  }
  /** 原生展开为普通数组：弹出可迭代对象并压入新数组。 */
  spreadToArray(): this {
    // 编译期折叠 `[...[a, b, c]]`：同块紧邻的 `MAKE_ARRAY n` 结果从未逃逸，
    // 改写为单条 SPREAD_ARRAY_LITERAL，省去一次分发与宿主展开迭代协议。
    // label() 会清空 lastEmittedOp，因此无跳转目标落入两条指令之间。
    if (this.lastEmittedOp === OP.MAKE_ARRAY) {
      const code = this.fn().code;
      const opPos = code.length - 2 - this.operandWidth;
      code[opPos] = OP.SPREAD_ARRAY_LITERAL & 0xff;
      code[opPos + 1] = (OP.SPREAD_ARRAY_LITERAL >>> 8) & 0xff;
      this.lastEmittedOp = OP.SPREAD_ARRAY_LITERAL;
      return this;
    }
    this.emit(OP.SPREAD_TO_ARRAY);
    return this;
  }
  /** 标量替换后的展开守卫：栈上 count 个元素按默认/篡改迭代器语义解析。 */
  resolveArraySpread(count: number): this {
    this.emit(OP.RESOLVE_ARRAY_SPREAD);
    this.emitOperand(count);
    return this;
  }
  /**
   * 连续整数 switch 跳转表：弹出栈顶判别值，常量池保存 `"min;t0,t1,...,default"`。
   * 表内为模块绝对偏移，在 build() 解析完所有标签后回填。
   */
  switchIntTable(
    min: number,
    targets: readonly number[],
    defaultTarget: number,
  ): this {
    const constIndex = this.addConstant(
      `__switch_table_${this.switchTablePatches.length}`,
    );
    this.switchTablePatches.push({
      functionId: this.functions.length,
      constIndex,
      min,
      labels: [...targets.map((id) => `B${id}`), `B${defaultTarget}`],
    });
    this.emit(OP.SWITCH_INT_TABLE);
    this.emitOperand(constIndex);
    return this;
  }
  /** 弹出 [target, iterable]，把展开项追加到 target 裸数组。 */
  spreadAppend(): this {
    this.emit(OP.SPREAD_APPEND);
    return this;
  }
  /** 把栈顶裸数组的原型恢复为 Array.prototype。 */
  finalizeArray(): this {
    this.emit(OP.FINALIZE_ARRAY);
    return this;
  }
  typeof_(): this {
    this.emit(OP.TYPEOF);
    return this;
  }
  forInKeys(): this {
    this.emit(OP.FOR_IN_KEYS);
    return this;
  }
  void_(): this {
    this.emit(OP.VOID);
    return this;
  }
  loadUp(depth: number, binding: number): this {
    this.emit(OP.LOAD_UPVALUE);
    this.emitOperand(depth);
    this.emitOperand(binding);
    return this;
  }
  storeUp(depth: number, binding: number): this {
    this.emit(OP.STORE_UPVALUE);
    this.emitOperand(depth);
    this.emitOperand(binding);
    return this;
  }
  makeClosure(functionId: number): this {
    this.emit(OP.MAKE_CLOSURE);
    this.emitOperand(functionId);
    return this;
  }
  rest(start: number): this {
    this.emit(OP.REST);
    this.emitOperand(start);
    return this;
  }
  makeClass(ctor: number, noBrand = false): this {
    this.emit(noBrand ? OP.MAKE_CLASS_NO_BRAND : OP.MAKE_CLASS);
    this.emitCtor(ctor);
    return this;
  }
  makeDerivedClass(ctor: number, noBrand = false): this {
    this.emit(noBrand ? OP.MAKE_DERIVED_CLASS_NO_BRAND : OP.MAKE_DERIVED_CLASS);
    this.emitCtor(ctor);
    return this;
  }
  makeMethod(functionId: number): this {
    this.emit(OP.MAKE_METHOD);
    this.emitOperand(functionId);
    return this;
  }
  makeNamedMethod(functionId: number, keySlot: number, prefix: number): this {
    this.emit(OP.MAKE_NAMED_METHOD);
    this.emitOperand(functionId);
    this.emitOperand(keySlot);
    this.emitOperand(prefix);
    return this;
  }
  makeObjectMethod(functionId: number): this {
    this.emit(OP.MAKE_OBJECT_METHOD);
    this.emitOperand(functionId);
    return this;
  }
  loadHome(): this {
    this.emit(OP.LOAD_HOME_OBJECT);
    return this;
  }
  getProto(): this {
    this.emit(OP.GET_PROTOTYPE);
    return this;
  }
  getPriv(priv: number, depth = 0): this {
    this.emit(OP.GET_PRIVATE);
    this.emitOperand(priv);
    this.emitOperand(depth);
    return this;
  }
  setPriv(priv: number, depth = 0): this {
    this.emit(OP.SET_PRIVATE);
    this.emitOperand(priv);
    this.emitOperand(depth);
    return this;
  }
  initPriv(priv: number, depth = 0): this {
    this.emit(OP.INIT_PRIVATE);
    this.emitOperand(priv);
    this.emitOperand(depth);
    return this;
  }
  getPrivStatic(priv: number): this {
    this.emit(OP.GET_PRIVATE_STATIC);
    this.emitOperand(priv);
    return this;
  }
  setPrivStatic(priv: number): this {
    this.emit(OP.SET_PRIVATE_STATIC);
    this.emitOperand(priv);
    return this;
  }
  initPrivStatic(priv: number): this {
    this.emit(OP.INIT_PRIVATE_STATIC);
    this.emitOperand(priv);
    return this;
  }
  construct(argc: number): this {
    this.emit(OP.CONSTRUCT);
    this.emitOperand(argc);
    return this;
  }
  await_(): this {
    this.emit(OP.AWAIT);
    return this;
  }
  yield_(): this {
    this.emit(OP.YIELD);
    return this;
  }
  using(isAsync: boolean): this {
    this.emit(OP.USING);
    this.emitOperand(isAsync ? 1 : 0);
    return this;
  }
  dispose(isAsync: boolean): this {
    this.emit(OP.DISPOSE);
    this.emitOperand(isAsync ? 1 : 0);
    return this;
  }
  loadNewTarget(): this {
    this.emit(OP.LOAD_NEW_TARGET);
    return this;
  }
  superCall(argc: number): this {
    this.emit(OP.SUPER_CALL);
    this.emitOperand(argc);
    return this;
  }
  setConstructResult(): this {
    this.emit(OP.SET_CONSTRUCT_RESULT);
    return this;
  }
  constructSpread(): this {
    this.emit(OP.CONSTRUCT_SPREAD);
    return this;
  }
  yieldDelegate(): this {
    this.emit(OP.YIELD_DELEGATE);
    return this;
  }
  loadImportMeta(): this {
    this.emit(OP.LOAD_IMPORT_META);
    return this;
  }
  dynamicImport(argc: number): this {
    this.emit(OP.DYNAMIC_IMPORT);
    this.emitOperand(argc);
    return this;
  }
  typeofGlobal(): this {
    this.emit(OP.TYPEOF_GLOBAL);
    return this;
  }
  superGet(): this {
    this.emit(OP.SUPER_GET);
    return this;
  }
  superCheckThis(): this {
    this.emit(OP.SUPER_CHECK_THIS);
    return this;
  }
  superSet(): this {
    this.emit(OP.SUPER_SET);
    return this;
  }
  markConst(slot: number): this {
    this.emit(OP.MARK_CONSTANT_BINDING);
    this.emitOperand(slot);
    return this;
  }
  hasPriv(priv: number, depth = 0): this {
    this.emit(OP.HAS_PRIVATE);
    this.emitOperand(priv);
    this.emitOperand(depth);
    return this;
  }
  checkDisposeError(): this {
    this.emit(OP.CHECK_DISPOSE_ERROR);
    return this;
  }
  refreshBinding(binding: number): this {
    this.emit(OP.REFRESH_BINDING);
    this.emitOperand(binding);
    return this;
  }
  markTdz(binding: number): this {
    this.emit(OP.MARK_TEMPORAL_DEAD_ZONE);
    this.emitOperand(binding);
    return this;
  }
  initBinding(binding: number): this {
    this.emit(OP.INIT_BINDING);
    this.emitOperand(binding);
    return this;
  }
  /** 融合初始化：`local[slot] = constants[k]`（不经过栈）。 */
  initConstBinding(binding: number, constIndex: number): this {
    this.emit(OP.INIT_CONST_BINDING);
    this.emitOperand(binding);
    this.emitOperand(constIndex);
    return this;
  }
  /** 融合初始化：`local[target] = local[source]`（先读源槽 TDZ）。 */
  initLocalBinding(target: number, source: number): this {
    this.emit(OP.INIT_LOCAL_BINDING);
    this.emitOperand(target);
    this.emitOperand(source);
    return this;
  }
  /** 融合初始化：`local[slot] = undefined`（不经过栈）。 */
  initUndefinedBinding(binding: number): this {
    this.emit(OP.INIT_UNDEFINED_BINDING);
    this.emitOperand(binding);
    return this;
  }
  initFnName(slot: number): this {
    this.emit(OP.INIT_FUNCTION_NAME);
    this.emitOperand(slot);
    return this;
  }
  checkConstructor(): this {
    this.emit(OP.CHECK_CONSTRUCTOR);
    return this;
  }
  makeAccessor(fn: number): this {
    this.emit(OP.MAKE_ACCESSOR);
    this.emitOperand(fn);
    return this;
  }
  loadDynamicHome(): this {
    this.emit(OP.LOAD_DYNAMIC_HOME_OBJECT);
    return this;
  }
  getIterator(): this {
    this.emit(OP.GET_ITERATOR);
    return this;
  }
  iteratorStep(): this {
    this.emit(OP.ITERATOR_STEP);
    return this;
  }
  /** 数组解构单步：`[op][iterator][done]`，压入 value 并缓存 done。 */
  iteratorStepValue(iterator: number, done: number): this {
    this.emit(OP.ITERATOR_STEP_VALUE);
    this.emitOperand(iterator);
    this.emitOperand(done);
    return this;
  }
  /** 二维循环回边融合：`first++` 后比较 `first <(=) base[index][key]`，为真跳转。 */
  incCmpLocalIndexPropShort(
    shortOp: Opcode,
    longOp: Opcode,
    first: number,
    base: number,
    index: number,
    key: number,
    target: string,
  ): this {
    return this.emitBranchSlot3ConstShort(
      shortOp,
      longOp,
      first,
      base,
      index,
      key,
      target,
    );
  }
  /** 数组解构初始化：弹出可迭代对象，写 iterator 与 done=false 两个槽。 */
  iteratorInit(iterator: number, done: number): this {
    this.emit(OP.ITERATOR_INIT);
    this.emitOperand(iterator);
    this.emitOperand(done);
    return this;
  }
  /** 解构结束检查：done 为假时关闭迭代器。 */
  iteratorCloseIfNotDone(iterator: number, done: number): this {
    this.emit(OP.ITERATOR_CLOSE_IF_NOT_DONE);
    this.emitOperand(iterator);
    this.emitOperand(done);
    return this;
  }
  /** 数组解构单步 + 声明初始化：`[op][iterator][done][binding]`。 */
  iteratorStepBinding(iterator: number, done: number, binding: number): this {
    this.emit(OP.ITERATOR_STEP_BINDING);
    this.emitOperand(iterator);
    this.emitOperand(done);
    this.emitOperand(binding);
    return this;
  }
  /** for-of 专用的 GetIterator：弹出可迭代对象，压入迭代器。 */
  iteratorOpen(): this {
    this.emit(OP.ITERATOR_OPEN);
    return this;
  }
  /**
   * for-of 迭代步 + 分支融合：写操作数后跟绝对跳转目标。
   * `stack` 为操作数槽位列表（1 个或 2 个）；未结束时压入 value 并跳到
   * `label`，结束时压入 undefined 占位并落空。
   */
  private iteratorNextBranchOp(
    op: Opcode,
    operands: readonly number[],
    label: string,
  ): this {
    this.emit(op);
    for (const operand of operands) {
      this.emitOperand(operand);
    }
    const fn = this.fn();
    fn.fixups.push({ pos: fn.code.length, label });
    this.emitTarget(0); // 先占位，build() 时回填绝对偏移
    return this;
  }
  /** for-of 迭代步 + 分支：两槽（迭代器与缓存的 next），未结束时跳到循环体。 */
  iteratorNextBranch(
    iterator: number,
    next: number,
    target: string,
    unchecked = false,
  ): this {
    return this.iteratorNextBranchOp(
      unchecked ? OP.ITERATOR_NEXT_UNCHECKED_BRANCH : OP.ITERATOR_NEXT_BRANCH,
      [iterator, next],
      target,
    );
  }
  /** 循环入口一次性判定迭代器是否为内建数组快速迭代器，压入布尔值。 */
  iteratorIsFast(iterator: number): this {
    this.emit(OP.ITERATOR_IS_FAST);
    this.emitOperand(iterator);
    return this;
  }
  /** for-of 快路径融合迭代步 + 分支：只读迭代器槽，未结束时跳到循环体。 */
  iteratorNextFastBranch(iterator: number, target: string): this {
    return this.iteratorNextBranchOp(
      OP.ITERATOR_NEXT_FAST_BRANCH,
      [iterator],
      target,
    );
  }
  /** for-of 慢路径融合迭代步 + 分支：读迭代器与缓存的 next，未结束时跳到循环体。 */
  iteratorNextSlowBranch(iterator: number, next: number, target: string): this {
    return this.iteratorNextBranchOp(
      OP.ITERATOR_NEXT_SLOW_BRANCH,
      [iterator, next],
      target,
    );
  }
  /** 数组 for-of 守卫：一次判定是否为内建未篡改数组，压入布尔值。 */
  checkArrayIterable(arr: number): this {
    this.emit(OP.CHECK_ARRAY_ITERABLE);
    this.emitOperand(arr);
    return this;
  }
  /** 数组 for-of 下标访问迭代步 + 分支：读 arr.length，未结束时跳到循环体。 */
  arrayIndexStepBranch(arr: number, index: number, target: string): this {
    return this.iteratorNextBranchOp(
      OP.ARRAY_INDEX_STEP_BRANCH,
      [arr, index],
      target,
    );
  }
  /** 数组 for-of 快路径迭代步 + 绑定初始化 + 累加融合（绝对跳转）。 */
  arrayIndexAccumLoopStep(
    arr: number,
    index: number,
    binding: number,
    target: number,
    loopLabel: string,
  ): this {
    return this.iteratorNextBranchOp(
      OP.ARRAY_INDEX_ACCUM_LOOP_STEP,
      [arr, index, binding, target],
      loopLabel,
    );
  }
  asyncFromSync(): this {
    this.emit(OP.ASYNC_FROM_SYNC);
    return this;
  }
  iteratorClose(): this {
    this.emit(OP.ITERATOR_CLOSE);
    return this;
  }
  iteratorCloseThrow(): this {
    this.emit(OP.ITERATOR_CLOSE_THROW);
    return this;
  }
  /**
   * 若上一条逻辑指令是 LOAD_LOCAL，把它原位改写为 LOAD_LOCAL_*_CONST 融合
   * 指令（`push local[slot] OP constants[k]`），省掉一次压栈与分发。label()
   * 会清空 lastEmittedOp，因此上一条一定与本指令同属一个基本块且紧邻；
   * 截断的是函数尾部字节，不会移动任何已有跳转目标或异常区间端点。
   */
  private fuseLoadLocalConst(op: Opcode, index: number): boolean {
    if (
      this.lastEmittedOp !== OP.LOAD_LOCAL ||
      this.lastEmittedOperand === undefined
    ) {
      return false;
    }
    const slot = this.lastEmittedOperand;
    this.fn().code.length -= 2 + this.operandWidth;
    this.emit(op);
    this.emitOperand(slot);
    this.emitOperand(index);
    return true;
  }
  addConst(index: number): this {
    if (this.fuseLoadLocalConst(OP.LOAD_LOCAL_ADD_CONST, index)) return this;
    this.emit(OP.ADD_CONST);
    this.emitOperand(index);
    return this;
  }
  subConst(index: number): this {
    if (this.fuseLoadLocalConst(OP.LOAD_LOCAL_SUB_CONST, index)) return this;
    this.emit(OP.SUB_CONST);
    this.emitOperand(index);
    return this;
  }
  mulConst(index: number): this {
    if (this.fuseLoadLocalConst(OP.LOAD_LOCAL_MUL_CONST, index)) return this;
    this.emit(OP.MUL_CONST);
    this.emitOperand(index);
    return this;
  }
  divConst(index: number): this {
    if (this.fuseLoadLocalConst(OP.LOAD_LOCAL_DIV_CONST, index)) return this;
    this.emit(OP.DIV_CONST);
    this.emitOperand(index);
    return this;
  }
  modConst(index: number): this {
    if (this.fuseLoadLocalConst(OP.LOAD_LOCAL_MOD_CONST, index)) return this;
    this.emit(OP.MOD_CONST);
    this.emitOperand(index);
    return this;
  }
  bitAnd(): this {
    this.emit(OP.BITWISE_AND);
    return this;
  }
  bitOr(): this {
    this.emit(OP.BITWISE_OR);
    return this;
  }
  bitXor(): this {
    this.emit(OP.BITWISE_XOR);
    return this;
  }
  shl(): this {
    this.emit(OP.SHIFT_LEFT);
    return this;
  }
  shr(): this {
    this.emit(OP.SHIFT_RIGHT);
    return this;
  }
  ushr(): this {
    this.emit(OP.SHIFT_RIGHT_UNSIGNED);
    return this;
  }
  bitNot(): this {
    this.emit(OP.BITWISE_NOT);
    return this;
  }
  instanceof_(): this {
    this.emit(OP.INSTANCEOF);
    return this;
  }
  in_(): this {
    this.emit(OP.IN);
    return this;
  }
  delete_(): this {
    this.emit(OP.DELETE);
    return this;
  }
  loadArguments(): this {
    this.emit(OP.LOAD_ARGUMENTS);
    return this;
  }
  not(): this {
    this.emit(OP.NOT);
    return this;
  }
  neg(): this {
    this.emit(OP.NEGATE);
    return this;
  }
  jump(label: string): this {
    this.emitJump(OP.JUMP, label);
    return this;
  }
  jumpIfFalse(label: string): this {
    this.emitJump(OP.JUMP_IF_FALSE, label);
    return this;
  }
  /** 短跳转（i8 相对）；越界时自动升格为绝对长跳转。 */
  jumpShort(label: string): this {
    this.emitJumpShort(OP.JUMP_SHORT, OP.JUMP, label);
    return this;
  }
  jumpIfFalseShort(label: string): this {
    this.emitJumpShort(OP.JUMP_IF_FALSE_SHORT, OP.JUMP_IF_FALSE, label);
    return this;
  }
  /**
   * 槽位真值分支（短跳转）：`[op][slot][rel i8]`。
   * 越界时由 build() 按 opcodePos 升格为绝对长跳转。
   */
  jumpIfLocalShort(
    shortOp: Opcode,
    longOp: Opcode,
    slot: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(slot);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /**
   * 栈顶值与常量比较 + 为假短跳转：`[op][constIndex][rel i8]`。
   * 越界时由 build() 按 opcodePos 升格为绝对长跳转。
   */
  cmpTopConstShort(
    shortOp: Opcode,
    longOp: Opcode,
    constIndex: number,
    label: string,
  ): this {
    const opcodePos = this.fn().code.length;
    this.emit(shortOp);
    this.emitOperand(constIndex);
    const fn = this.fn();
    fn.fixups.push({
      pos: fn.code.length,
      label,
      short: true,
      longOp,
      opcodePos,
    });
    fn.code.push(0);
    return this;
  }
  /** 值位置局部槽比较：`[op][first][second]`，栈 [] → [boolean]。 */
  cmpValuesLocal(op: Opcode, first: number, second: number): this {
    this.emit(op);
    this.emitOperand(first);
    this.emitOperand(second);
    return this;
  }
  call(argc: number): this {
    this.emit(OP.CALL);
    this.emitOperand(argc);
    return this;
  }
  /** 入口函数递归自调用：栈 [callee, args…]，callee 来自 LOAD_ENTRY_FUNC。 */
  callSelf(argc: number): this {
    this.emit(OP.CALL_SELF);
    this.emitOperand(argc);
    return this;
  }
  /** 入口函数递归自调用：实参为 `slot - constants[k]`（slot + 常量两操作数）。 */
  callSelfLocalSubConst(slot: number, constIndex: number): this {
    this.emit(OP.CALL_SELF_LOCAL_SUB_CONST);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /**
   * 无接收者调用：复用 CALL，实参个数操作数的最高位作为「栈上无 thisArg」标志。
   *
   * 不新增 opcode / switch 分支（实测新增 case 会让所有调用场景回退）。
   * 标志固定用 bit 7（0x80）：argc 限制在 0..127，标志值落在 128..255，
   * 无论模块编码宽度是 u8 还是 u16 都成立；预解码把 u8 操作数升为 u16 时数值不变，
   * 运行时统一按 0x80 解码。argc > 127 时编译器不启用该融合。
   */
  callUndef(argc: number): this {
    if (argc > 0x7f) throw new OperandOverflowError(argc);
    this.emit(OP.CALL);
    this.emitOperand(argc | 0x80);
    return this;
  }
  return_(): this {
    // 窥孔：同一基本块内紧邻的 `PUSH_CONST k; RETURN` / `LOAD_LOCAL s; RETURN`
    // 合并为 RETURN_CONST / RETURN_LOCAL，省一次分发。label() 会清空
    // lastEmittedOp，所以能走到这里说明两条指令之间没有跳转目标落入。
    const lastOp = this.lastEmittedOp;
    const lastOperand = this.lastEmittedOperand;
    if (
      lastOperand !== undefined &&
      !this.fn().suppressReturnFusion &&
      lastOp === OP.PUSH_CONST
    ) {
      this.fn().code.length -= 2 + this.operandWidth;
      return this.returnConst(lastOperand);
    }
    if (
      lastOperand !== undefined &&
      !this.fn().suppressReturnFusion &&
      lastOp === OP.LOAD_LOCAL
    ) {
      this.fn().code.length -= 2 + this.operandWidth;
      return this.returnLocal(lastOperand);
    }
    this.emit(OP.RETURN);
    return this;
  }
  throw_(): this {
    this.emit(OP.THROW);
    return this;
  }
  halt(): this {
    this.emit(OP.HALT);
    return this;
  }
  /** 生成器 body 起点：执行到此挂起（见 OP.PAUSE）。 */
  pause(): this {
    this.emit(OP.PAUSE);
    return this;
  }

  // ── 返回与局部+常量超级指令 ──
  /** 超级指令：直接返回常量池项，等价于 `PUSH_CONST k; RETURN`。 */
  returnConst(constIndex: number): this {
    this.emit(OP.RETURN_CONST);
    this.emitOperand(constIndex);
    return this;
  }
  /** 超级指令：直接返回局部槽位，等价于 `LOAD_LOCAL slot; RETURN`。 */
  returnLocal(slot: number): this {
    this.emit(OP.RETURN_LOCAL);
    this.emitOperand(slot);
    return this;
  }
  /** 超级指令：`push local[slot] + constants[k]` 到栈，等价于 `LOAD_LOCAL slot; ADD_CONST k`。 */
  loadLocalAddConst(slot: number, constIndex: number): this {
    this.emit(OP.LOAD_LOCAL_ADD_CONST);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /** 超级指令：`push local[slot] - constants[k]` 到栈，等价于 `LOAD_LOCAL slot; SUB_CONST k`。 */
  loadLocalSubConst(slot: number, constIndex: number): this {
    this.emit(OP.LOAD_LOCAL_SUB_CONST);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /** 超级指令：`push local[slot] * constants[k]` 到栈，等价于 `LOAD_LOCAL slot; MUL_CONST k`。 */
  loadLocalMulConst(slot: number, constIndex: number): this {
    this.emit(OP.LOAD_LOCAL_MUL_CONST);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /** 超级指令：`push local[slot] / constants[k]` 到栈，等价于 `LOAD_LOCAL slot; DIV_CONST k`。 */
  loadLocalDivConst(slot: number, constIndex: number): this {
    this.emit(OP.LOAD_LOCAL_DIV_CONST);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /** 超级指令：`push local[slot] % constants[k]` 到栈，等价于 `LOAD_LOCAL slot; MOD_CONST k`。 */
  loadLocalModConst(slot: number, constIndex: number): this {
    this.emit(OP.LOAD_LOCAL_MOD_CONST);
    this.emitOperand(slot);
    this.emitOperand(constIndex);
    return this;
  }
  /** 超级指令：`local[b] = local[a]`，等价于 `LOAD_LOCAL a; STORE_LOCAL b`。 */
  copyLocalToAccAndStore(slotA: number, slotB: number): this {
    this.emit(OP.COPY_LOCAL_TO_ACC_AND_STORE);
    this.emitOperand(slotA);
    this.emitOperand(slotB);
    return this;
  }

  /** 在当前位置打标签（标签位置为函数内字节偏移）。 */
  label(name: string): this {
    const fn = this.fn();
    if (fn.labels.has(name)) throw new Error(`duplicate label: ${name}`);
    fn.labels.set(name, fn.code.length);
    // 基本块边界重置窥孔状态，避免跨基本块误合并。
    this.lastEmittedOp = undefined;
    this.lastEmittedOperand = undefined;
    return this;
  }

  /**
   * 短跳转松弛：把越界的短跳转逐级升格为绝对长跳转，直到全部落在 i8 范围。
   * 标签、其余 fixup、异常表区间与 bodyOffset 均按位移同步调整。
   */
  private relaxShortJumps(): void {
    for (const fn of this.functions) {
      let changed = true;
      while (changed) {
        changed = false;
        for (const fix of fn.fixups) {
          if (!fix.short) continue;
          const labelPos = fn.labels.get(fix.label);
          if (labelPos === undefined)
            throw new Error(`undefined label: ${fix.label}`);
          const rel = labelPos - (fix.pos + 1);
          if (rel < -128 || rel > 127) {
            this.widenShortJump(fn, fix);
            changed = true;
          }
        }
      }
    }
  }

  /** 把单个短跳转升格为长跳转，并平移后续位置。 */
  private widenShortJump(fn: FunctionState, fix: Fixup): void {
    // opcodePos 指向短跳转 opcode 的起始字节；emitJumpShort 的 fixup 未显式
    // 记录 opcodePos，此时需从占位符位置向前回退 2 字节（opcode 固定 2 字节）。
    const opcodePos = fix.opcodePos ?? fix.pos - 2;
    if (fix.longOp === undefined)
      throw new Error("IR build error: short jump missing long opcode");
    // 把短跳转 opcode 改写为长跳转 opcode，占 2 字节（低字节在前）。
    fn.code[opcodePos] = fix.longOp & 0xff;
    fn.code[opcodePos + 1] = (fix.longOp >>> 8) & 0xff;
    // 用 targetWidth 个占位字节替换原 1 字节操作数。
    const placeholder = new Array<number>(this.targetWidth).fill(0);
    fn.code.splice(fix.pos, 1, ...placeholder);
    const delta = this.targetWidth - 1;

    for (const [name, pos] of fn.labels) {
      if (pos > fix.pos) fn.labels.set(name, pos + delta);
    }
    for (const other of fn.fixups) {
      if (other === fix) continue;
      if (other.pos > fix.pos) other.pos += delta;
      // 融合指令的短跳转把操作数前的 opcode 位置显式记在 opcodePos，升格
      // 其它短跳转后同样要跟着平移，否则后续升格会改写错位的 opcode。
      if (other.opcodePos !== undefined && other.opcodePos > fix.pos) {
        other.opcodePos += delta;
      }
    }
    for (const entry of fn.exceptions) {
      if (entry.start > fix.pos) entry.start += delta;
      if (entry.end > fix.pos) entry.end += delta;
      if (entry.handler > fix.pos) entry.handler += delta;
    }
    if (fn.bodyOffset > fix.pos) fn.bodyOffset += delta;
    fix.short = false;
  }

  /** 生成最终模块；会解析所有跳转标签（短跳转按 i8 相对，长跳转按绝对偏移）。 */
  build(): BytecodeModule {
    if (this.current)
      throw new Error(
        "there is an unfinished function (missing endFunction())",
      );

    this.relaxShortJumps();

    // 无保护 + 平坦帧：仅当函数同时满足 constFree + tdzFree、没有嵌套函数 /
    // arguments 映射，且所有指令要么有 PLAIN 变体、要么不触碰槽位环境时，
    // 才把基础指令原位改写为 PLAIN 变体并标记 flatEnvironment（bit 1024）。
    // 这样运行时帧可以直接用裸值数组存槽位，无需 Cell 分配与解引用。
    for (const fn of this.functions) {
      if ((fn.flags & 768) !== 768) continue;
      if ((fn.flags & 128) !== 0 && (fn.flags & 2048) === 0) continue;
      const code = fn.code;
      let flat = true;
      for (let pos = 0; pos < code.length;) {
        const op = code[pos]! | (code[pos + 1]! << 8);
        if (!PLAIN_OPCODE_ALIAS.has(op) && !FLAT_SAFE_OPCODES.has(op)) {
          flat = false;
          break;
        }
        pos += instructionSize(op, this.targetWidth, this.operandWidth);
      }
      if (!flat) continue;
      fn.flags |= 1024;
      for (let pos = 0; pos < code.length;) {
        const op = code[pos]! | (code[pos + 1]! << 8);
        const plain = PLAIN_OPCODE_ALIAS.get(op);
        if (plain !== undefined) {
          code[pos] = plain & 0xff;
          code[pos + 1] = (plain >>> 8) & 0xff;
        }
        pos += instructionSize(op, this.targetWidth, this.operandWidth);
      }
    }

    const functions: FunctionEntry[] = [];
    const exceptions: {
      functionId: number;
      start: number;
      end: number;
      handler: number;
      kind: "catch" | "finally";
    }[] = [];
    const codeParts: number[] = [];
    let base = 0;

    this.functions.forEach((fn, functionId) => {
      for (const fix of fn.fixups) {
        const labelPos = fn.labels.get(fix.label);
        if (labelPos === undefined)
          throw new Error(`undefined label: ${fix.label}`);
        if (fix.short) {
          // 短跳转：i8 相对操作数结束位置（函数内相对，同一函数内）。
          const rel = labelPos - (fix.pos + 1);
          if (rel < -128 || rel > 127)
            throw new Error(`jump offset ${rel} does not fit in i8`);
          fn.code[fix.pos] = rel & 0xff;
          continue;
        }
        const absolute = (base + labelPos) >>> 0;
        if (this.targetWidth === 2) {
          if (absolute > 0xffff) throw new JumpTargetOverflowError(absolute);
          fn.code[fix.pos] = absolute & 0xff;
          fn.code[fix.pos + 1] = (absolute >>> 8) & 0xff;
        } else {
          fn.code[fix.pos] = absolute & 0xff;
          fn.code[fix.pos + 1] = (absolute >>> 8) & 0xff;
          fn.code[fix.pos + 2] = (absolute >>> 16) & 0xff;
          fn.code[fix.pos + 3] = (absolute >>> 24) & 0xff;
        }
      }
      for (const patch of this.switchTablePatches) {
        if (patch.functionId !== functionId) continue;
        const offsets = patch.labels.map((label) => {
          const pos = fn.labels.get(label);
          if (pos === undefined) throw new Error(`undefined label: ${label}`);
          return (base + pos) >>> 0;
        });
        this.constants[patch.constIndex] = `${patch.min};${offsets.join(",")}`;
      }
      functions.push({
        nameIndex: fn.nameIndex,
        paramCount: fn.paramCount,
        length: fn.length,
        localCount: fn.localCount,
        codeOffset: base,
        codeLength: fn.code.length,
        flags: fn.flags,
        bodyOffset: fn.bodyOffset,
      });
      for (const entry of fn.exceptions) {
        // IR 记录的区间与 handler 是函数内相对偏移；运行期 reader.pos 是
        // 模块绝对偏移，这里统一加上函数基址，否则嵌套函数的异常表不生效。
        exceptions.push({
          functionId,
          start: base + entry.start,
          end: base + entry.end,
          handler: base + entry.handler,
          kind: entry.kind,
        });
      }
      codeParts.push(...fn.code);
      base += fn.code.length;
    });

    return {
      version: FORMAT_VERSION,
      featureFlags: 0,
      targetWidth: this.targetWidth,
      operandWidth: this.operandWidth,
      seed: 0,
      constants: this.constants,
      functions,
      exceptions,
      code: Uint8Array.from(codeParts),
    };
  }
}
