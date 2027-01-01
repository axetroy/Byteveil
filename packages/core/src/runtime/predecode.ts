/**
 * 加载期预解码：把 u8 紧凑操作数展开为 u16。
 *
 * 序列化产物为减小体积，操作数常按 1 字节编码（operandWidth=1）；解释器主循环
 * 里大量内联热路径都只在 operandWidth===2 时走「直读字节数组」快路径，否则只能
 * 调用 `readOperand()` / `readU8()`。运行时创建时一次性做这项预解码后，模块
 * 的 operandWidth 恒为 2，所有热路径都走内联直读分支。短跳转仍保持 i8 相对形态，
 * 展开后若偏移超出 i8 范围则升格为对应的长跳转形态并重算目标；只有没有长跳
 * 变体的 PLAIN 短跳越界时才整体回退原始字节码。字节码格式与序列化保持不变，
 * 只影响内存中的执行形态。
 */

import type {
  BytecodeModule,
  Constant,
  ExceptionEntry,
  FunctionEntry,
  TargetWidth,
} from "../bytecode/container.js";
import {
  LAYOUT_CONST_TARGET,
  LAYOUT_CTOR,
  LAYOUT_INVALID,
  LAYOUT_SLOT2_CONST_TARGET,
  LAYOUT_SLOT2_CONST2_TARGET,
  LAYOUT_SLOT2_TARGET,
  LAYOUT_SLOT3_CONST_TARGET,
  LAYOUT_SLOT3_TARGET,
  LAYOUT_SLOT4_TARGET,
  LAYOUT_SLOT_CONST_TARGET,
  LAYOUT_SLOT_TARGET,
  LAYOUT_TARGET,
  isShortTarget,
  layoutSize,
  operandCount,
  opcodeLayout,
  widenLayout,
  widenShortOpcode,
} from "../bytecode/opcodes.js";

function readU16(code: Uint8Array, pos: number): number {
  return code[pos]! | (code[pos + 1]! << 8);
}

function writeU16(out: Uint8Array, pos: number, value: number): void {
  out[pos] = value & 0xff;
  out[pos + 1] = (value >>> 8) & 0xff;
}

function writeTarget(
  out: Uint8Array,
  pos: number,
  value: number,
  targetWidth: TargetWidth,
): void {
  if (targetWidth === 2) {
    out[pos] = value & 0xff;
    out[pos + 1] = (value >>> 8) & 0xff;
    return;
  }
  out[pos] = value & 0xff;
  out[pos + 1] = (value >>> 8) & 0xff;
  out[pos + 2] = (value >>> 16) & 0xff;
  out[pos + 3] = (value >>> 24) & 0xff;
}

function readTarget(
  code: Uint8Array,
  pos: number,
  targetWidth: TargetWidth,
): number {
  if (targetWidth === 2) return readU16(code, pos);
  return (
    (code[pos]! |
      (code[pos + 1]! << 8) |
      (code[pos + 2]! << 16) |
      (code[pos + 3]! << 24)) >>>
    0
  );
}

/** 把模块预解码为固定 u16 操作数的形态（短跳转保持短形态，越界时升格）；已是 u16 时原样返回。 */
export function predecodeModule(module: BytecodeModule): BytecodeModule {
  if (module.operandWidth !== 1) return module;
  const targetWidth = module.targetWidth;
  const code = module.code;

  interface Planned {
    readonly oldStart: number;
    readonly oldOp: number;
    readonly oldLayout: number;
    readonly oldSize: number;
    /** 展开后短跳越界，需要升格为长跳形态。 */
    wide: boolean;
  }
  const planned: Planned[] = [];
  let oldPos = 0;
  while (oldPos < code.length) {
    if (oldPos + 2 > code.length) return module;
    const oldOp = readU16(code, oldPos);
    const oldLayout = opcodeLayout(oldOp);
    if (oldLayout === LAYOUT_INVALID) return module;
    const oldSize = layoutSize(oldLayout, targetWidth, 1);
    if (oldSize <= 0) return module;
    const newSize = layoutSize(oldLayout, targetWidth, 2);
    if (newSize <= 0) return module;
    planned.push({
      oldStart: oldPos,
      oldOp,
      oldLayout,
      oldSize,
      wide: false,
    });
    oldPos += oldSize;
  }

  // 旧指令起点 → 新指令起点。短跳升格会改变后续所有位置，因此反复重算直到
  // 没有短跳越界（每次至少升格一条，最多 planned.length 轮）。
  const starts = new Map<number, number>();
  let newPos = 0;
  for (;;) {
    starts.clear();
    newPos = 0;
    for (const item of planned) {
      const layout = item.wide ? widenLayout(item.oldLayout) : item.oldLayout;
      const newSize = layoutSize(layout, targetWidth, 2);
      if (newSize <= 0) return module;
      starts.set(item.oldStart, newPos);
      newPos += newSize;
    }
    starts.set(oldPos, newPos);

    let changed = false;
    for (const item of planned) {
      if (item.wide || !isShortTarget(item.oldLayout)) continue;
      const rel = (code[item.oldStart + item.oldSize - 1]! << 24) >> 24;
      const oldTarget = item.oldStart + item.oldSize + rel;
      const newTarget = starts.get(oldTarget);
      if (newTarget === undefined) return module;
      const newStart = starts.get(item.oldStart)!;
      const newSize = layoutSize(item.oldLayout, targetWidth, 2);
      const newRel = newTarget - (newStart + newSize);
      if (newRel < -128 || newRel > 127) {
        // 没有长跳变体（PLAIN 短跳）时无法升格，整体退回原始字节码。
        if (widenShortOpcode(item.oldOp) < 0) return module;
        item.wide = true;
        changed = true;
      }
    }
    if (!changed) break;
  }

  const out = new Uint8Array(newPos);
  const switchTableIndices: number[] = [];
  for (const item of planned) {
    const { oldStart, oldLayout } = item;
    const newStart = starts.get(oldStart)!;
    const layout = item.wide ? widenLayout(oldLayout) : oldLayout;
    const op = item.wide ? widenShortOpcode(item.oldOp) : item.oldOp;
    const newSize = layoutSize(layout, targetWidth, 2);
    writeU16(out, newStart, op);
    let cursor = newStart + 2;
    let oldCursor = oldStart + 2;

    if (isShortTarget(oldLayout)) {
      const n = operandCount(oldLayout);
      for (let i = 0; i < n; i++) {
        writeU16(out, cursor, code[oldCursor]!);
        cursor += 2;
        oldCursor += 1;
      }
      const rel = (code[oldCursor]! << 24) >> 24;
      const oldTarget = oldStart + item.oldSize + rel;
      const newTarget = starts.get(oldTarget);
      if (newTarget === undefined) return module;
      if (item.wide) {
        writeTarget(out, cursor, newTarget, targetWidth);
      } else {
        const newRel = newTarget - (newStart + newSize);
        if (newRel < -128 || newRel > 127) return module;
        out[cursor] = newRel & 0xff;
      }
      continue;
    }
    if (oldLayout === LAYOUT_CTOR) {
      for (let i = 0; i < 4; i++) out[cursor + i] = code[oldCursor + i]!;
      continue;
    }
    if (
      oldLayout === LAYOUT_TARGET ||
      oldLayout === LAYOUT_SLOT_TARGET ||
      oldLayout === LAYOUT_CONST_TARGET ||
      oldLayout === LAYOUT_SLOT2_TARGET ||
      oldLayout === LAYOUT_SLOT_CONST_TARGET ||
      oldLayout === LAYOUT_SLOT2_CONST_TARGET ||
      oldLayout === LAYOUT_SLOT2_CONST2_TARGET ||
      oldLayout === LAYOUT_SLOT3_CONST_TARGET ||
      oldLayout === LAYOUT_SLOT3_TARGET ||
      oldLayout === LAYOUT_SLOT4_TARGET
    ) {
      const n = operandCount(oldLayout);
      for (let i = 0; i < n; i++) {
        writeU16(out, cursor, code[oldCursor]!);
        cursor += 2;
        oldCursor += 1;
      }
      const oldTarget = readTarget(code, oldCursor, targetWidth);
      const newTarget = starts.get(oldTarget);
      if (newTarget === undefined) return module;
      writeTarget(out, cursor, newTarget, targetWidth);
      continue;
    }
    const n = operandCount(oldLayout);
    // SWITCH_INT_TABLE（348，LAYOUT_CONST）：常量池内的绝对跳转表也要重映射。
    if (readU16(code, oldStart) === 348) {
      switchTableIndices.push(code[oldCursor]!);
    }
    for (let i = 0; i < n; i++) {
      writeU16(out, cursor, code[oldCursor]!);
      cursor += 2;
      oldCursor += 1;
    }
  }

  // 重映射函数表、异常表与生成器 bodyOffset。
  const functions: FunctionEntry[] = [];
  for (const fn of module.functions) {
    const newStart = starts.get(fn.codeOffset);
    const oldEnd = fn.codeOffset + fn.codeLength;
    const newEnd = starts.get(oldEnd);
    if (newStart === undefined || newEnd === undefined) return module;
    let bodyOffset = 0;
    if (fn.bodyOffset > 0) {
      const oldBody = starts.get(fn.codeOffset + fn.bodyOffset);
      if (oldBody === undefined) return module;
      bodyOffset = oldBody - newStart;
    }
    functions.push({
      ...fn,
      codeOffset: newStart,
      codeLength: newEnd - newStart,
      bodyOffset,
    });
  }
  const exceptions: ExceptionEntry[] = [];
  for (const ex of module.exceptions) {
    const start = starts.get(ex.start);
    const end = starts.get(ex.end);
    const handler = starts.get(ex.handler);
    if (start === undefined || end === undefined || handler === undefined) {
      return module;
    }
    exceptions.push({ ...ex, start, end, handler });
  }

  let constants: Constant[] | undefined;
  for (const index of switchTableIndices) {
    const raw = (constants ?? module.constants)[index];
    if (typeof raw !== "string") return module;
    const sep = raw.indexOf(";");
    const targets = raw
      .slice(sep + 1)
      .split(",")
      .map(Number);
    const mapped = targets.map((t) => starts.get(t));
    if (mapped.some((t) => t === undefined)) return module;
    if (constants === undefined) constants = module.constants.slice();
    constants[index] = raw.slice(0, sep + 1) + mapped.join(",");
  }

  // 展开后短跳可能升格为长跳，opcode 集合可能变化；旧的紧凑映射表只对应
  // 原始字节码，不能再用于重新序列化，清掉让序列化器按新代码重算。
  const { opcodeOrder: _staleOpcodeOrder, ...rest } = module;
  return {
    ...rest,
    operandWidth: 2,
    constants: constants ?? module.constants,
    functions,
    exceptions,
    code: out,
  };
}
