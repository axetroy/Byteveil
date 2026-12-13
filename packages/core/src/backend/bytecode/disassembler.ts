/**
 * 反汇编器：把 {@link BytecodeModule} 渲染为可读文本。
 *
 * 开发构建必须始终能检查逻辑字节码；发布构建可移除调试元数据，但本工具不受影响。
 */

import { NO_NAME, type BytecodeModule, type Constant } from "./container.js";
import { instructionSize, isOpcode, OPCODE_INFO } from "./isa.js";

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
      const op = module.code[pos]!;
      if (!isOpcode(op)) {
        lines.push(`  ${pos}: <非法 Opcode ${op}>`);
        break;
      }
      const info = OPCODE_INFO[op];
      let operand = "";
      if (info.operand === "target") {
        operand =
          module.targetWidth === 2
            ? ` ${readU16(module.code, pos + 1)}`
            : ` ${readU32(module.code, pos + 1)}`;
      } else if (info.operand === "target-short") {
        const rel = (module.code[pos + 1]! << 24) >> 24;
        operand = ` ${pos + 2 + rel} (rel ${rel})`;
      } else if (
        info.operand === "slots2-target-short" ||
        info.operand === "slots2-target"
      ) {
        const w = module.operandWidth;
        const first = readOperand(module.code, pos + 1, w);
        const second = readOperand(module.code, pos + 1 + w, w);
        const relPos = pos + 1 + 2 * w;
        if (info.operand === "slots2-target-short") {
          const rel = (module.code[relPos]! << 24) >> 24;
          operand = ` ${first} ${second} ${relPos + 1 + rel} (rel ${rel})`;
        } else {
          const target =
            module.targetWidth === 2
              ? readU16(module.code, relPos)
              : readU32(module.code, relPos);
          operand = ` ${first} ${second} ${target}`;
        }
      } else if (
        info.operand === "slots2-const-target-short" ||
        info.operand === "slots2-const-target"
      ) {
        const w = module.operandWidth;
        const first = readOperand(module.code, pos + 1, w);
        const second = readOperand(module.code, pos + 1 + w, w);
        const key = readOperand(module.code, pos + 1 + 2 * w, w);
        const relPos = pos + 1 + 3 * w;
        if (info.operand === "slots2-const-target-short") {
          const rel = (module.code[relPos]! << 24) >> 24;
          operand = ` ${first} ${second} ${key} ${relPos + 1 + rel} (rel ${rel})`;
        } else {
          const target =
            module.targetWidth === 2
              ? readU16(module.code, relPos)
              : readU32(module.code, relPos);
          operand = ` ${first} ${second} ${key} ${target}`;
        }
      } else if (info.operand === "slots3") {
        const w = module.operandWidth;
        operand = ` ${readOperand(module.code, pos + 1, w)} ${readOperand(module.code, pos + 1 + w, w)} ${readOperand(module.code, pos + 1 + 2 * w, w)}`;
      } else if (info.operand === "ctor") {
        operand = ` ${readU32(module.code, pos + 1)}`;
      } else if (info.operand === "depth-index" || info.operand === "slots2") {
        const w = module.operandWidth;
        operand = ` ${readOperand(module.code, pos + 1, w)} ${readOperand(module.code, pos + 1 + w, w)}`;
      } else if (info.operand === "const" || info.operand === "name") {
        const value = readOperand(module.code, pos + 1, module.operandWidth);
        operand = ` ${value} ; ${formatConstant(module.constants[value])}`;
      } else if (info.operand !== "none") {
        operand = ` ${readOperand(module.code, pos + 1, module.operandWidth)}`;
      }
      lines.push(`  ${pos}: ${info.name}${operand}`);
      pos += instructionSize(op, module.targetWidth, module.operandWidth);
    }
  });

  return lines.join("\n");
}
