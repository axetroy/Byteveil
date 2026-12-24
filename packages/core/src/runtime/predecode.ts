/**
 * 加载期预解码：把指令流展开为对齐的 `Uint16Array` 指令字。
 *
 * 序列化产物为减小体积，操作数常按 1 字节编码（operandWidth=1），短跳转使用
 * i8 相对偏移。加载期一次性把操作数展开为 u16、把 `_SHORT` 跳转升格为绝对
 * 跳转型，使每条指令长度都是偶数、每个 u16 操作数都落在偶数字节位置。随后
 * 同一段内存同时以 `Uint16Array` 视图（words）提供给解释器读取，执行期不再
 * 逐字节拼装 `readU16`。字节码格式与序列化保持不变，只影响内存中的执行形态。
 */

import type {
  BytecodeModule,
  ExceptionEntry,
  FunctionEntry,
  TargetWidth,
} from "../bytecode/container.js";
import {
  LAYOUT_CTOR,
  LAYOUT_INVALID,
  LAYOUT_SLOT2_CONST_TARGET,
  LAYOUT_SLOT2_TARGET,
  LAYOUT_SLOT_CONST_TARGET,
  LAYOUT_TARGET,
  isShortTarget,
  layoutSize,
  operandCount,
  opcodeLayout,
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
  out[pos] = value & 0xff;
  out[pos + 1] = (value >>> 8) & 0xff;
  if (targetWidth === 4) {
    out[pos + 2] = (value >>> 16) & 0xff;
    out[pos + 3] = (value >>> 24) & 0xff;
  }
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

/** 短跳转 opcode → 对应绝对跳转 opcode（按 ISA 编号）。 */
function longJumpOpcode(op: number): number {
  if (op === 74) return 66; // JUMP_SHORT → JUMP
  if (op === 75) return 67; // JUMP_IF_FALSE_SHORT → JUMP_IF_FALSE
  // 其余 `_SHORT` 指令均在 ISA 中紧邻其长形态（短编号 + 1）。
  return op + 1;
}

function readOperand(code: Uint8Array, pos: number, width: 1 | 2): number {
  return width === 1 ? code[pos]! : readU16(code, pos);
}

/**
 * 把模块预解码为 u16 操作数 + 对齐指令字流形态。
 *
 * 已是预解码结果（带 words）时原样返回。遇到非法布局或无法重映射的目标时
 * 整体回退原始模块，避免产生半改写的代码段。
 */
export function predecodeModule(module: BytecodeModule): BytecodeModule {
  if (module.words !== undefined) return module;
  const targetWidth = module.targetWidth;
  const sourceWidth = module.operandWidth;
  const code = module.code;

  // 第一遍：确定每条旧指令的位置映射与新编码长度。
  const starts = new Map<number, number>();
  interface Planned {
    readonly oldStart: number;
    readonly oldOp: number;
    readonly oldLayout: number;
    readonly newOp: number;
    readonly newLayout: number;
    readonly oldSize: number;
    readonly newSize: number;
  }
  const planned: Planned[] = [];
  let oldPos = 0;
  let newPos = 0;
  while (oldPos < code.length) {
    if (oldPos + 2 > code.length) return module;
    const oldOp = readU16(code, oldPos);
    const oldLayout = opcodeLayout(oldOp);
    if (oldLayout === LAYOUT_INVALID) return module;
    const oldSize = layoutSize(oldLayout, targetWidth, sourceWidth);
    if (oldSize <= 0) return module;
    const newOp = isShortTarget(oldLayout) ? longJumpOpcode(oldOp) : oldOp;
    const newLayout = opcodeLayout(newOp);
    if (newLayout === LAYOUT_INVALID) return module;
    const newSize = layoutSize(newLayout, targetWidth, 2);
    if (newSize <= 0) return module;
    starts.set(oldPos, newPos);
    planned.push({
      oldStart: oldPos,
      oldOp,
      oldLayout,
      newOp,
      newLayout,
      oldSize,
      newSize,
    });
    oldPos += oldSize;
    newPos += newSize;
  }
  starts.set(oldPos, newPos);
  if (newPos % 2 !== 0) return module;

  // 第二遍：生成新的对齐代码段并重映射所有跳转目标。
  const out = new Uint8Array(newPos);
  for (const item of planned) {
    const { oldStart, oldLayout, newOp, newLayout, oldSize, newSize } = item;
    const newStart = starts.get(oldStart)!;
    writeU16(out, newStart, newOp);
    let cursor = newStart + 2;
    let oldCursor = oldStart + 2;
    const n = operandCount(oldLayout);
    for (let i = 0; i < n; i++) {
      writeU16(out, cursor, readOperand(code, oldCursor, sourceWidth));
      cursor += 2;
      oldCursor += sourceWidth;
    }
    if (isShortTarget(oldLayout)) {
      const rel = (code[oldCursor]! << 24) >> 24;
      const oldTarget = oldStart + oldSize + rel;
      const newTarget = starts.get(oldTarget);
      if (newTarget === undefined) return module;
      writeTarget(out, cursor, newTarget, targetWidth);
      continue;
    }
    if (oldLayout === LAYOUT_CTOR) {
      // CTOR 操作数是 u32，新旧形态一致，直接复制 4 字节。
      for (let i = 0; i < 4; i++) out[cursor + i] = code[oldCursor + i]!;
      continue;
    }
    if (
      newLayout === LAYOUT_TARGET ||
      newLayout === LAYOUT_SLOT2_TARGET ||
      newLayout === LAYOUT_SLOT_CONST_TARGET ||
      newLayout === LAYOUT_SLOT2_CONST_TARGET
    ) {
      const oldTarget = readTarget(code, oldCursor, targetWidth);
      const newTarget = starts.get(oldTarget);
      if (newTarget === undefined) return module;
      writeTarget(out, cursor, newTarget, targetWidth);
    }
    // 非跳转操作数已逐个写入；newSize 与 cursor 对齐由布局保证。
    void newSize;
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

  // 判断哪些函数可走扁平槽位：无闭包逃逸，且只使用已实现扁平语义的白名单
  // 指令。白名单式判定宁可少优化，也不漏掉任何仍按 Cell 形态访问槽位的指令。
  const flatAllowed = new Set([
    2, 5, 6, 14, 15, 17, 37, 47, 66, 76, 77, 139, 140, 168, 173, 174, 189, 190,
    193, 194, 259, 260, 261, 262, 264, 265, 280, 291, 303, 304, 305,
  ]);

  const flatFunctions: boolean[] = [];
  for (let fid = 0; fid < functions.length; fid++) {
    const fn = functions[fid]!;
    // async / generator / 含嵌套函数（可能捕获环境）/ 带异常表的函数一律保持
    // Cell 环境，避免与递归尾调用或异常路径交互。
    let flat =
      (fn.flags & (1 | 4 | 128)) === 0 &&
      !exceptions.some((ex) => ex.functionId === fid);
    if (flat) {
      let p = fn.codeOffset;
      const end = fn.codeOffset + fn.codeLength;
      while (p < end) {
        const op = readU16(out, p);
        const layout = opcodeLayout(op);
        const size = layoutSize(layout, targetWidth, 2);
        if (size <= 0) {
          flat = false;
          break;
        }
        if (!flatAllowed.has(op)) {
          flat = false;
          break;
        }
        p += size;
      }
    }
    flatFunctions.push(flat);
  }

  // words 与 code 共享同一块 ArrayBuffer：解释器按指令字直接读取 u16。
  const words = new Uint16Array(out.buffer, out.byteOffset, out.length >> 1);
  return {
    ...module,
    operandWidth: 2,
    functions,
    exceptions,
    code: out,
    opcodeOrder: undefined,
    flatFunctions,
    words,
  };
}
