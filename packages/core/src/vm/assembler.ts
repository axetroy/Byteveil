/**
 * 寄存器模块的汇编器：打标签、发指令、回填绝对跳转目标。
 *
 * 编码格式：1 字节 Opcode + 定长操作数（所有逻辑操作数统一为 u16）。
 */

import { ROP, type RegOpcode } from "./isa.js";
import { regInstructionSize } from "./transform.js";
import type {
  RegConstant,
  RegExceptionEntry,
  RegFunctionEntry,
  RegModule,
} from "./module.js";

/** 跳转目标相对指令起始字节的偏移；用于窥孔优化时改写绝对目标。 */
const TARGET_OFFSETS: ReadonlyMap<number, number> = new Map([
  [ROP.JUMP, 1],
  [ROP.JUMP_IF_FALSE, 3],
  [ROP.CMP_BRANCH, 7],
  [ROP.CMP_BRANCH_LOCAL, 7],
  [ROP.CMP_LOCAL_CONST, 7],
  [ROP.CMP_LOCAL_PROP_CONST, 9],
  [ROP.INC_CMP_LOCAL, 7],
  [ROP.INC_CMP_LOCAL_PROP_CONST, 9],
  [ROP.FUSED_LOOP_BODY, 19],
]);

/** 可融合进循环体的累加指令 → 子类型编号。 */
const FUSABLE_ACCUM: ReadonlyMap<number, number> = new Map([
  [ROP.ACCUM_LOCAL, 0],
  [ROP.ACCUM_LOCAL_INDEX_LOCAL, 1],
  [ROP.ACCUM_CONST_LOCAL, 2],
  [ROP.ACCUM_LOCAL_MUL, 3],
]);

const readU16 = (code: Uint8Array, pos: number): number =>
  code[pos]! | (code[pos + 1]! << 8);

/**
 * 单函数窥孔优化：
 * 1. 跳转目标若落在无条件 JUMP 上，直接指向最终目标（消除跳板）。
 * 2. 删除目标恰好是下一条指令的无条件 JUMP（消除多余跳转）。
 * 返回新字节码与旧偏移到新偏移的映射，供异常表重定位。
 */
function peepholeFunction(
  fn: RegFunctionEntry,
  exceptions: readonly RegExceptionEntry[],
): {
  code: Uint8Array;
  offsetMap: number[];
} {
  const old = fn.code;
  const starts: number[] = [];
  const ops: number[] = [];
  for (let pos = 0; pos < old.length;) {
    const op = old[pos]!;
    starts.push(pos);
    ops.push(op);
    pos += regInstructionSize(op);
  }
  const jumpTargets = new Map<number, number>();
  for (let i = 0; i < starts.length; i++) {
    if (ops[i] === ROP.JUMP) {
      jumpTargets.set(starts[i]!, readU16(old, starts[i]! + 1));
    }
  }
  const resolveTarget = (target: number): number => {
    let cur = target;
    for (let guard = 0; guard < starts.length + 1; guard++) {
      const next = jumpTargets.get(cur);
      if (next === undefined) return cur;
      cur = next;
    }
    return cur;
  };

  // 第一轮：把跳到跳板的指令目标改为最终目标。
  for (let i = 0; i < starts.length; i++) {
    const to = TARGET_OFFSETS.get(ops[i]!);
    if (to === undefined) continue;
    const oldTarget = readU16(old, starts[i]! + to);
    const finalTarget = resolveTarget(oldTarget);
    if (finalTarget !== oldTarget) {
      old[starts[i]! + to] = finalTarget & 0xff;
      old[starts[i]! + to + 1] = (finalTarget >> 8) & 0xff;
    }
  }

  // 第二轮：删除目标就是下一条指令的无条件 JUMP。
  const removed = new Set<number>();
  for (let i = 0; i < starts.length; i++) {
    if (ops[i] !== ROP.JUMP) continue;
    const start = starts[i]!;
    const target = readU16(old, start + 1);
    if (target === start + 3) removed.add(start);
  }

  const kept: number[] = [];
  for (let i = 0; i < starts.length; i++) {
    if (!removed.has(starts[i]!)) kept.push(i);
  }

  // 收集所有跳转目标与异常边界；被融合/删除的中间指令不能是控制流入口。
  const branchTargets = new Set<number>();
  for (let i = 0; i < starts.length; i++) {
    if (removed.has(starts[i]!)) continue;
    const to = TARGET_OFFSETS.get(ops[i]!);
    if (to !== undefined) {
      branchTargets.add(readU16(old, starts[i]! + to));
    }
  }
  const boundary = new Set<number>();
  for (const entry of exceptions) {
    boundary.add(entry.start);
    boundary.add(entry.end);
    boundary.add(entry.handler);
  }

  interface Fusion {
    readonly bytes: Uint8Array;
    readonly exitTarget: number;
    readonly skipStarts: readonly number[];
  }
  const fusions = new Map<number, Fusion>();
  const fusedSkip = new Set<number>();
  for (let k = 0; k < kept.length; k++) {
    const i = kept[k]!;
    const subkind = FUSABLE_ACCUM.get(ops[i]!);
    if (subkind === undefined || k + 2 >= kept.length) continue;
    const incIdx = kept[k + 1]!;
    const jumpIdx = kept[k + 2]!;
    const accumStart = starts[i]!;
    const incStart = starts[incIdx]!;
    const jumpStart = starts[jumpIdx]!;
    const incOp = ops[incIdx]!;
    if (
      (incOp !== ROP.INC_CMP_LOCAL && incOp !== ROP.INC_CMP_LOCAL_PROP_CONST) ||
      ops[jumpIdx] !== ROP.JUMP
    ) {
      continue;
    }
    const jumpTarget = readU16(old, jumpStart + 1);
    if (jumpTarget !== accumStart) continue;
    if (
      branchTargets.has(incStart) ||
      branchTargets.has(jumpStart) ||
      boundary.has(incStart) ||
      boundary.has(jumpStart)
    ) {
      continue;
    }

    // 按 FUSED_LOOP_BODY 布局编码原操作数，退出目标取 INC_CMP 的分支目标。
    const bytes = new Uint8Array(21);
    bytes[0] = ROP.FUSED_LOOP_BODY;
    const put = (index: number, value: number): void => {
      const at = 1 + index * 2;
      bytes[at] = value & 0xff;
      bytes[at + 1] = (value >> 8) & 0xff;
    };
    put(0, subkind | (incOp === ROP.INC_CMP_LOCAL_PROP_CONST ? 4 : 0));
    let accumKind = 0;
    let a = 0;
    let b = 0;
    let c = 0;
    if (subkind === 0) {
      accumKind = readU16(old, accumStart + 1);
      a = readU16(old, accumStart + 3);
      b = readU16(old, accumStart + 5);
    } else if (subkind === 1) {
      accumKind = readU16(old, accumStart + 1);
      a = readU16(old, accumStart + 3);
      b = readU16(old, accumStart + 5);
      c = readU16(old, accumStart + 7);
    } else if (subkind === 2) {
      accumKind = readU16(old, accumStart + 1);
      a = readU16(old, accumStart + 3);
      b = readU16(old, accumStart + 5);
    } else {
      a = readU16(old, accumStart + 1);
      b = readU16(old, accumStart + 3);
      c = readU16(old, accumStart + 5);
    }
    put(1, accumKind);
    put(2, a);
    put(3, b);
    put(4, c);
    put(5, readU16(old, incStart + 1));
    put(6, readU16(old, incStart + 3));
    put(7, readU16(old, incStart + 5));
    let exitTarget: number;
    if (incOp === ROP.INC_CMP_LOCAL_PROP_CONST) {
      put(8, readU16(old, incStart + 7));
      exitTarget = readU16(old, incStart + 9);
    } else {
      put(8, 0);
      exitTarget = readU16(old, incStart + 7);
    }
    put(9, exitTarget);
    fusions.set(accumStart, {
      bytes,
      exitTarget,
      skipStarts: [incStart, jumpStart],
    });
    fusedSkip.add(incStart);
    fusedSkip.add(jumpStart);
    k += 2;
  }

  const offsetMap = new Array<number>(old.length + 1).fill(0);
  let newLength = 0;
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!;
    offsetMap[start] = newLength;
    if (removed.has(start) || fusedSkip.has(start)) continue;
    const fusion = fusions.get(start);
    newLength += fusion === undefined ? regInstructionSize(ops[i]!) : 21;
  }
  offsetMap[old.length] = newLength;

  const code = new Uint8Array(newLength);
  let writePos = 0;
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!;
    if (removed.has(start) || fusedSkip.has(start)) continue;
    const fusion = fusions.get(start);
    if (fusion !== undefined) {
      code.set(fusion.bytes, writePos);
      const target = offsetMap[fusion.exitTarget]!;
      code[writePos + 19] = target & 0xff;
      code[writePos + 20] = (target >> 8) & 0xff;
      writePos += 21;
      continue;
    }
    const size = regInstructionSize(ops[i]!);
    code.set(old.subarray(start, start + size), writePos);
    const to = TARGET_OFFSETS.get(ops[i]!);
    if (to !== undefined) {
      const target = offsetMap[readU16(old, start + to)]!;
      code[writePos + to] = target & 0xff;
      code[writePos + to + 1] = (target >> 8) & 0xff;
    }
    writePos += size;
  }
  return { code, offsetMap };
}

class FnAssembler {
  readonly code: number[] = [];
  readonly labels = new Map<string, number>();
  private readonly fixups: { pos: number; label: string }[] = [];

  constructor(
    readonly name: string | undefined,
    readonly paramCount: number,
    readonly length: number,
    readonly slotCount: number,
    readonly flags: number,
  ) {}

  op(op: RegOpcode): void {
    this.code.push(op);
  }
  u16(value: number): void {
    if (value < 0 || value > 0xffff) {
      throw new Error(`Byteveil VM: u16 operand out of range: ${value}`);
    }
    this.code.push(value & 0xff, (value >> 8) & 0xff);
  }
  target(label: string): void {
    this.u16(0);
    this.fixups.push({ pos: this.code.length - 2, label });
  }
  bind(label: string): void {
    this.labels.set(label, this.code.length);
  }
  labelPos(label: string): number {
    const pos = this.labels.get(label);
    if (pos === undefined) {
      throw new Error(`Byteveil VM: undefined label ${label}`);
    }
    return pos;
  }
  finish(registerCount: number): RegFunctionEntry {
    for (const fixup of this.fixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) {
        throw new Error(`Byteveil VM: undefined label ${fixup.label}`);
      }
      this.code[fixup.pos] = target & 0xff;
      this.code[fixup.pos + 1] = (target >> 8) & 0xff;
    }
    return {
      name: this.name,
      paramCount: this.paramCount,
      length: this.length,
      registerCount,
      slotCount: this.slotCount,
      code: Uint8Array.from(this.code),
      flags: this.flags,
    };
  }
}

export class RegAssembler {
  private readonly constants: RegConstant[] = [];
  private readonly constantKeys = new Map<string, number>();
  private readonly functions: RegFunctionEntry[] = [];
  private readonly exceptions: RegExceptionEntry[] = [];

  addConstant(value: RegConstant): number {
    const key = Object.is(value, -0)
      ? "number:-0"
      : value instanceof RegExp
        ? `regexp:${value.source}/${value.flags}`
        : `${typeof value}:${String(value)}`;
    const existing = this.constantKeys.get(key);
    if (existing !== undefined) return existing;
    const index = this.constants.length;
    this.constants.push(value);
    this.constantKeys.set(key, index);
    return index;
  }

  beginFunction(
    name: string | undefined,
    paramCount: number,
    length: number,
    slotCount: number,
    flags = 0,
  ): FnAssembler {
    return new FnAssembler(name, paramCount, length, slotCount, flags);
  }

  addFunction(fn: RegFunctionEntry): void {
    this.functions.push(fn);
  }

  addException(entry: RegExceptionEntry): void {
    this.exceptions.push(entry);
  }

  build(): RegModule {
    const functions = this.functions.slice();
    const offsetMaps: number[][] = [];
    for (let i = 0; i < functions.length; i++) {
      const fnExceptions = this.exceptions.filter(
        (entry) => entry.functionId === i,
      );
      const result = peepholeFunction(functions[i]!, fnExceptions);
      functions[i] = { ...functions[i]!, code: result.code };
      offsetMaps.push(result.offsetMap);
    }
    const exceptions = this.exceptions.map((entry) => {
      const map = offsetMaps[entry.functionId];
      if (map === undefined) return entry;
      return {
        ...entry,
        start: map[entry.start] ?? entry.start,
        end: map[entry.end] ?? entry.end,
        handler: map[entry.handler] ?? entry.handler,
      };
    });
    return {
      constants: this.constants,
      functions,
      exceptions,
    };
  }
}

/** 反汇编寄存器模块为可读文本（开发与测试用）。 */
export function disassembleRegModule(module: RegModule): string {
  const names = new Map<number, string>();
  // 延迟避免循环依赖：直接读 ROP 表由调用方传入名称更简单，这里用简单映射。
  const lines: string[] = [];
  module.constants.forEach((value, index) => {
    lines.push(`  const[${index}] = ${formatConstant(value)}`);
  });
  module.functions.forEach((fn, index) => {
    lines.push(
      `func #${index} ${fn.name ?? "<anonymous>"} params=${fn.paramCount} regs=${fn.registerCount} slots=${fn.slotCount}`,
    );
    lines.push(`  code=[${Array.from(fn.code).join(",")}]`);
  });
  void names;
  return lines.join("\n");
}

function formatConstant(value: RegConstant): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return `${value}n`;
  if (value instanceof RegExp) return String(value);
  return String(value);
}

/** 用 ROP 名称标注一条指令起始位置（测试 / 调试辅助）。 */
export function regOpcodeName(op: number, names: readonly string[]): string {
  return names[op] ?? `UNKNOWN_${op}`;
}

export { ROP };
