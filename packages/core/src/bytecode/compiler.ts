/**
 * 字节码编译器：把 {@link FunctionIR} 编译为 {@link BytecodeModule}。
 *
 * 由于 M2 的 IR 与逻辑指令同构，本阶段是近乎 1:1 的翻译：局部变量 BindingId
 * 映射为物理槽位，基本块映射为带标签的代码段，终结指令映射为跳转 / 返回 / 抛出。
 */

import type { BindingId } from "../analysis/binding.js";
import type {
  BasicBlock,
  BinaryOperator,
  FunctionIR,
  IRInstruction,
  Terminator,
  UnaryOperator,
} from "../ir/nodes.js";
import { BytecodeBuilder } from "./builder.js";
import type { BytecodeModule } from "./container.js";

function blockLabel(id: number): string {
  return `B${id}`;
}

export function compileIR(ir: FunctionIR): BytecodeModule {
  // 槽位 = 绑定在 [params, ...locals] 中的下标（分析器已按此顺序分配 slot）。
  const slotOf = new Map<BindingId, number>();
  [...ir.params, ...ir.locals].forEach((binding, index) =>
    slotOf.set(binding, index),
  );

  const builder = new BytecodeBuilder();
  builder.beginFunction({
    name: ir.name,
    paramCount: ir.params.length,
    localCount: ir.params.length + ir.locals.length,
  });

  for (const block of ir.blocks) {
    builder.label(blockLabel(block.id));
    for (const instruction of block.instructions) {
      emitInstruction(builder, instruction, slotOf);
    }
    emitTerminator(builder, block.terminator);
  }

  builder.endFunction();
  return builder.build();
}

function emitInstruction(
  builder: BytecodeBuilder,
  instruction: IRInstruction,
  slotOf: Map<BindingId, number>,
): void {
  switch (instruction.op) {
    case "push-const":
      builder.pushConst(instruction.value);
      return;
    case "push-undefined":
      builder.pushUndefined();
      return;
    case "load-local":
      builder.loadLocal(requireSlot(slotOf, instruction.binding));
      return;
    case "store-local":
      builder.storeLocal(requireSlot(slotOf, instruction.binding));
      return;
    case "load-global":
      builder.loadGlobal(instruction.name);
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
    case "get-property":
      builder.getProp();
      return;
    case "set-property":
      builder.setProp();
      return;
    case "binary":
      emitBinary(builder, instruction.operator);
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
      builder.call(instruction.argc);
      return;
  }
}

function emitTerminator(builder: BytecodeBuilder, term: Terminator): void {
  switch (term.op) {
    case "jump":
      builder.jump(blockLabel(term.target));
      return;
    case "branch":
      // 条件为假跳 else，否则继续执行 then。
      builder.jumpIfFalse(blockLabel(term.else));
      builder.jump(blockLabel(term.then));
      return;
    case "return":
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
      // 一元加为恒等，无需指令。
      return;
    case "typeof":
      builder.typeof_();
      return;
    case "void":
      builder.void_();
      return;
  }
}

function requireSlot(
  slotOf: Map<BindingId, number>,
  binding: BindingId,
): number {
  const slot = slotOf.get(binding);
  if (slot === undefined) {
    throw new Error(`字节码编译错误：绑定 ${binding} 没有对应槽位`);
  }
  return slot;
}

/** 便捷封装：校验并编译单个函数的 IR。 */
export function compileFunctionIR(ir: FunctionIR): BytecodeModule {
  // 校验由调用方（pipeline）负责；此处直接编译。
  return compileIR(ir);
}

export type { BasicBlock };
