/**
 * 反汇编器：把 {@link BytecodeModule} 渲染为可读文本。
 *
 * 开发构建必须始终能检查逻辑字节码；发布构建可移除调试元数据，但本工具不受影响。
 */

import { NO_NAME, type BytecodeModule, type Constant } from "./container.js";
import { OP, opcodeName } from "./isa.js";
import {
  LAYOUT_CONST,
  LAYOUT_CTOR,
  LAYOUT_NAME,
  instructionSize,
  isOpcode,
  isShortTarget,
  opcodeLayout,
  operandCount,
  targetOffset,
} from "./opcodes.js";

function readU16(code: Uint8Array, pos: number): number {
  return code[pos]! | (code[pos + 1]! << 8);
}

function readU32(code: Uint8Array, pos: number): number {
  return (
    (code[pos]! |
      (code[pos + 1]! << 8) |
      (code[pos + 2]! << 16) |
      (code[pos + 3]! << 24)) >>>
    0
  );
}

function readOperand(code: Uint8Array, pos: number, width: 1 | 2): number {
  return width === 1 ? code[pos]! : code[pos]! | (code[pos + 1]! << 8);
}

/** 读跳转目标：宽度由模块的 targetWidth 决定。 */
function readTarget(code: Uint8Array, pos: number, targetWidth: 2 | 4): number {
  return targetWidth === 2 ? readU16(code, pos) : readU32(code, pos);
}

/** 短跳转：打印解析后的绝对目标，并保留原始相对偏移。 */
function formatShortTarget(code: Uint8Array, pos: number): string {
  const rel = (code[pos]! << 24) >> 24;
  return `${pos + 1 + rel} (rel ${rel})`;
}

function formatConstant(value: Constant | undefined): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return `${value}n`;
  return String(value);
}

function functionName(module: BytecodeModule, nameIndex: number): string {
  if (nameIndex === NO_NAME) return "<anonymous>";
  return formatConstant(module.constants[nameIndex]);
}

/** 生成完整反汇编文本。 */
export function disassemble(module: BytecodeModule): string {
  const lines: string[] = [];

  lines.push(
    `Byteveil 字节码 v${module.version}（featureFlags=${module.featureFlags}）`,
  );

  lines.push(`常量池 (${module.constants.length}):`);
  module.constants.forEach((constant, index) => {
    lines.push(`  [${index}] ${formatConstant(constant)}`);
  });

  lines.push(`函数表 (${module.functions.length}):`);
  module.functions.forEach((fn, index) => {
    lines.push(
      `  #${index} ${functionName(module, fn.nameIndex)} params=${fn.paramCount} locals=${fn.localCount} code=[${fn.codeOffset}, ${fn.codeOffset + fn.codeLength})`,
    );
  });

  module.functions.forEach((fn, index) => {
    lines.push(`函数 #${index} ${functionName(module, fn.nameIndex)}:`);
    const end = fn.codeOffset + fn.codeLength;
    let pos = fn.codeOffset;
    while (pos < end) {
      const op = module.code[pos]! | (module.code[pos + 1]! << 8);
      if (!isOpcode(op)) {
        lines.push(`  ${pos}: <非法 Opcode ${op}>`);
        break;
      }
      const layout = opcodeLayout(op);
      const w = module.operandWidth;
      // 先按形状读 0–3 个 u16 操作数，再按需要追加跳转目标。
      const parts: string[] = [];
      const plain = operandCount(layout);
      const operandBase = pos + 2;
      for (let i = 0; i < plain; i++) {
        parts.push(String(readOperand(module.code, operandBase + i * w, w)));
      }
      const jumpAt = targetOffset(layout, w);
      if (jumpAt >= 0) {
        // targetOffset 返回的是相对指令起点的偏移（已含 2 字节 opcode）；
        // operandBase 是紧跟 opcode 之后的位置，所以目标操作数在
        // operandBase + jumpAt - 1（与 opcodeWidth=2 时的 pos + jumpAt + 1 一致）。
        const targetPos = operandBase + jumpAt - 1;
        parts.push(
          isShortTarget(layout)
            ? formatShortTarget(module.code, targetPos)
            : String(readTarget(module.code, targetPos, module.targetWidth)),
        );
      } else if (layout === LAYOUT_CTOR) {
        parts.push(String(readU32(module.code, operandBase)));
      } else if (layout === LAYOUT_CONST || layout === LAYOUT_NAME) {
        // 常量 / 全局名下标后面补一段解析结果，便于阅读。
        const value = Number(parts[0]);
        parts[0] = `${value} ; ${formatConstant(module.constants[value])}`;
      }
      // CALL 的 argc bit 7 是「栈上无 thisArg」标志（无接收者调用融合）。
      let displayName = opcodeName(op);
      if (op === OP.CALL && parts.length > 0) {
        const raw = Number(parts[0]);
        if ((raw & 0x80) !== 0) {
          parts[0] = String(raw & 0x7f);
          displayName = "CALL_UNDEF";
        }
      }
      const operand = parts.length > 0 ? ` ${parts.join(" ")}` : "";
      lines.push(`  ${pos}: ${displayName}${operand}`);
      pos += instructionSize(op, module.targetWidth, module.operandWidth);
    }
  });

  return lines.join("\n");
}
