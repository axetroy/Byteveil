/**
 * 函数表可达性裁剪：只保留从根目标函数可达的嵌套函数 IR。
 *
 * IR 构建器按作用域分析产物为所有嵌套函数各生成一份 IR；若某个函数从未被
 * 创建（例如位于被常量折叠裁掉的分支、或声明绑定从未被引用），它不会出现在
 * 任何可达指令的 `make-closure` / 类构造引用里，继续编译只会白占函数表与常量
 * 池、泄露死分支字符串。这里沿函数引用做闭包可达性遍历，并重排函数 id、同步
 * 重映射临时绑定（临时绑定 ID 由函数 id 推导）与重算 `hasNestedFunction`。
 *
 * 根函数无条件保留；异常处理器边已在逐函数优化阶段处理，这里只看指令引用。
 */

import type { BindingId } from "../analysis/binding.js";
import {
  TEMP_BINDING_BASE,
  type FunctionIR,
  type IRInstruction,
} from "./nodes.js";
import { instructionFunction, remapInstruction } from "./relocate.js";
import { MAX_TEMP_SLOTS } from "./slots.js";

/** 是否在可达代码里创建了嵌套函数 / 类等可能捕获当前环境的对象。 */
function createsNestedFunction(
  instructions: readonly IRInstruction[],
): boolean {
  return instructions.some(
    (instruction) => instructionFunction(instruction) !== undefined,
  );
}

/**
 * 裁剪不可达函数并重映射函数 id。
 *
 * @param irs 同一目标组内的全部函数 IR（id 连续、从根开始）
 * @param rootId 根函数 id，始终保留
 */
export function pruneUnreachableFunctions(
  irs: readonly FunctionIR[],
  rootId: number,
): FunctionIR[] {
  const byId = new Map<number, FunctionIR>();
  for (const ir of irs) byId.set(ir.id, ir);

  const reachable = new Set<number>();
  const queue: number[] = [rootId];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (reachable.has(id)) continue;
    const ir = byId.get(id);
    if (!ir) continue;
    reachable.add(id);
    for (const block of ir.blocks) {
      for (const instruction of block.instructions) {
        const ref = instructionFunction(instruction);
        if (ref !== undefined && !reachable.has(ref.id)) queue.push(ref.id);
      }
    }
  }

  const kept = irs
    .filter((ir) => reachable.has(ir.id))
    .sort((a, b) => a.id - b.id);
  // 没有函数被裁掉（且编号已经连续）时只需刷新 hasNestedFunction，避免无谓的
  // 全量指令克隆。
  if (
    kept.length === irs.length &&
    kept.every((ir, index) => ir.id === index)
  ) {
    return kept.map((ir) => {
      const hasNestedFunction = ir.blocks.some((block) =>
        createsNestedFunction(block.instructions),
      );
      return Boolean(ir.hasNestedFunction) === hasNestedFunction
        ? ir
        : { ...ir, hasNestedFunction };
    });
  }
  const newIds = new Map<number, number>();
  kept.forEach((ir, index) => newIds.set(ir.id, index));

  const mapFunction = (id: number): number => {
    const mapped = newIds.get(id);
    if (mapped === undefined) {
      throw new Error(
        `IR prune error: instruction references unreachable function ${id}`,
      );
    }
    return mapped;
  };

  return kept.map((ir, newId) => {
    const oldId = ir.id;
    const mapBinding = (binding: BindingId): BindingId => {
      if (binding < TEMP_BINDING_BASE) return binding;
      // 临时绑定布局：TEMP_BASE + 函数 id * MAX_TEMP_SLOTS + 槽位号。
      const offset = binding - TEMP_BINDING_BASE - oldId * MAX_TEMP_SLOTS;
      if (offset < 0 || offset >= MAX_TEMP_SLOTS) {
        throw new Error(
          `IR prune error: temp binding ${binding} does not belong to function ${oldId}`,
        );
      }
      return TEMP_BINDING_BASE + newId * MAX_TEMP_SLOTS + offset;
    };
    const blocks = ir.blocks.map((block) => ({
      ...block,
      instructions: block.instructions.map((instruction) =>
        remapInstruction(instruction, mapBinding, mapFunction, (priv) => priv),
      ),
    }));
    const hasNestedFunction = blocks.some((block) =>
      createsNestedFunction(block.instructions),
    );
    return {
      ...ir,
      id: newId,
      params: ir.params.map(mapBinding),
      locals: ir.locals.map(mapBinding),
      blocks,
      hasNestedFunction,
    };
  });
}
