/**
 * 多个虚拟化目标的 IR 命名空间重定位。
 *
 * 一个 `@virtualize` 目标连同它的嵌套闭包会被各自完整分析一遍，编号都从 0 开始：
 * 函数 id、用户绑定 id、私有名 id、临时绑定 id 全部重叠。要把多个目标编进**同一个
 * 模块**（共享常量池与一份运行时实例），就必须先把它们搬到互不重叠的编号区间。
 *
 * 必须在全部单函数优化之后执行：常量传播与指令融合依赖分析阶段的
 * `fnNameBindingIds`，而槽位复用按 `ir.id` 推导临时绑定 ID，重定位之后
 * 两项语义都会改变。因此本 pass 只改 ID、不改结构。
 */

import type { BindingId } from "../analysis/binding.js";
import { NO_NAME } from "../bytecode/container.js";
import {
  TEMP_BINDING_BASE,
  type FunctionIR,
  type IRInstruction,
} from "./nodes.js";
import { MAX_TEMP_SLOTS } from "./slots.js";

/** 一组 IR = 一个虚拟化目标及其嵌套闭包。 */
export interface RelocationResult {
  /** 按新函数 id 升序排列的全部函数 IR（数组下标即函数表索引）。 */
  readonly irs: readonly FunctionIR[];
  /** 每组根函数的新 id，包装器据此调用。 */
  readonly rootIds: readonly number[];
}

/** 跨越所有组累加，保证新编号区间互不相交。 */
interface Offsets {
  functionDelta: number;
  bindingDelta: number;
  privDelta: number;
}

function isTempBinding(id: BindingId): boolean {
  return id >= TEMP_BINDING_BASE;
}

/** 指令里引用到的各命名空间最大编号（不含临时绑定，后者由函数 id 决定）。 */
function groupExtents(group: readonly FunctionIR[]): {
  maxFunctionId: number;
  minFunctionId: number;
  maxBinding: number;
  maxPriv: number;
} {
  let maxFunctionId = 0;
  let minFunctionId = Number.POSITIVE_INFINITY;
  let maxBinding = -1;
  let maxPriv = -1;

  const noteBinding = (id: BindingId): void => {
    if (!isTempBinding(id) && id > maxBinding) maxBinding = id;
  };

  for (const ir of group) {
    maxFunctionId = Math.max(maxFunctionId, ir.id);
    minFunctionId = Math.min(minFunctionId, ir.id);
    for (const id of ir.params) noteBinding(id);
    for (const id of ir.locals) noteBinding(id);
    for (const block of ir.blocks) {
      for (const instruction of block.instructions) {
        for (const id of instructionBindings(instruction)) noteBinding(id);
        const priv = instructionPriv(instruction);
        if (priv !== undefined && priv > maxPriv) maxPriv = priv;
      }
    }
  }

  if (!Number.isFinite(minFunctionId)) minFunctionId = 0;
  return { maxFunctionId, minFunctionId, maxBinding, maxPriv };
}

/** 指令读写的绑定 id（含跨帧与全局词法）。 */
function instructionBindings(instruction: IRInstruction): readonly BindingId[] {
  switch (instruction.op) {
    case "load-local":
    case "store-local":
    case "store-const-local":
    case "get-property-const-local":
    case "load-local-optional":
    case "get-property-local-const":
    case "load-up":
    case "store-up":
    case "declare-global-lex":
    case "mark-const":
    case "refresh-binding":
    case "mark-tdz":
    case "init-binding":
    case "init-const-binding":
    case "init-undefined-binding":
    case "init-fn-name":
    case "inc-local":
    case "accum-const-local":
      return [instruction.binding];
    case "add-locals":
    case "sub-locals":
    case "mul-locals":
    case "div-locals":
    case "mod-locals":
    case "accum-local":
    case "load-local2":
    case "cmp-branch":
    case "cmp-local-prop-const":
    case "inc-cmp-local":
    case "inc-cmp-local-prop-const":
      return [instruction.first, instruction.second];
    case "cmp-local-const":
      return [instruction.first];
    case "copy-local":
    case "init-local-binding":
      return [instruction.source, instruction.target];
    case "cache-bigint-call":
      return [instruction.binding, instruction.target];
    case "accum-local-index-local":
    case "accum-index-loop-step":
      return [instruction.target, instruction.base, instruction.index];
    case "accum-local-loop-step":
      return [
        instruction.target,
        instruction.first,
        instruction.index,
        instruction.bound,
      ];
    case "accum-local-const-loop-step":
      return [instruction.target, instruction.first, instruction.index];
    case "accum-const-loop-step":
    case "accum-local-mul-const-loop-step":
      return [instruction.target, instruction.index, instruction.bound];
    case "array-index-accum-loop-step":
      return [
        instruction.arr,
        instruction.index,
        instruction.binding,
        instruction.target,
      ];
    case "accum-local-arith-loop-step":
      return [
        instruction.target,
        instruction.first,
        instruction.index,
        instruction.bound,
      ];
    case "accum-local-mul":
      return [instruction.target, instruction.first, instruction.second];
    case "accum-local-mul-const":
      return [instruction.target, instruction.first];
    case "accum-up-local":
    case "accum-up-up":
      return [instruction.binding, instruction.source];
    case "accum-prop-const-local":
      return [instruction.target];
    case "accum-prop-local-local":
      return [instruction.target, instruction.source];
    case "accum-prop-const-local-sub":
    case "accum-prop-const-local-mul":
    case "accum-prop-const-local-div":
    case "accum-prop-const-local-mod":
      return [instruction.target];
    case "accum-prop-local-local-sub":
    case "accum-prop-local-local-mul":
    case "accum-prop-local-local-div":
    case "accum-prop-local-local-mod":
      return [instruction.target, instruction.source];
    case "get-property-local-dynamic":
      return [instruction.target, instruction.key];
    case "set-property-local":
      return [instruction.obj, instruction.key, instruction.value];
    case "prop-accum-local":
      return [
        instruction.obj,
        instruction.key,
        instruction.source,
        instruction.result,
      ];
    case "prop-accum-const-local":
      return [instruction.obj, instruction.key, instruction.result];
    case "set-function-name-key":
      return [instruction.key];
    case "make-method":
      return instruction.nameKey === undefined ? [] : [instruction.nameKey];
    case "get-property-local-const-store":
      return [instruction.target, instruction.source];
    case "iterator-is-fast":
    case "iterator-next-fast-branch":
      return [instruction.iterator];
    case "iterator-next-branch":
    case "iterator-next-slow-branch":
      return [instruction.iterator, instruction.next];
    case "for-in-step":
      return [
        instruction.obj,
        instruction.keys,
        instruction.index,
        instruction.key,
      ];
    case "iterator-step-value":
    case "iterator-init":
    case "iterator-close-if-not-done":
      return [instruction.iterator, instruction.done];
    default:
      return [];
  }
}

/** 指令引用的私有名 id。 */
function instructionPriv(instruction: IRInstruction): number | undefined {
  switch (instruction.op) {
    case "get-priv":
    case "set-priv":
    case "init-priv":
    case "get-priv-static":
    case "set-priv-static":
    case "init-priv-static":
    case "has-priv":
      return instruction.priv;
    default:
      return undefined;
  }
}

/** 指令引用的函数 id；`NO_NAME` 是「没有构造函数」哨兵，不算函数引用。 */
export function instructionFunction(
  instruction: IRInstruction,
): { readonly field: "function" | "ctor"; readonly id: number } | undefined {
  switch (instruction.op) {
    case "make-closure":
    case "make-method":
    case "make-object-method":
    case "make-accessor":
      return instruction.function === NO_NAME
        ? undefined
        : { field: "function", id: instruction.function };
    case "make-class":
    case "make-derived-class":
      return instruction.ctor === NO_NAME
        ? undefined
        : { field: "ctor", id: instruction.ctor };
    default:
      return undefined;
  }
}

/** 按给定映射重写一条指令中的绑定 / 函数 / 私有名引用。 */
export function remapInstruction(
  instruction: IRInstruction,
  mapBinding: (id: BindingId) => BindingId,
  mapFunction: (id: number) => number,
  mapPriv: (id: number) => number,
): IRInstruction {
  const fnRef = instructionFunction(instruction);
  if (fnRef) {
    const next = mapFunction(fnRef.id);
    if (fnRef.field === "ctor") {
      return {
        ...(instruction as { op: "make-class"; ctor: number }),
        ctor: next,
      };
    }
    if (instruction.op === "make-method" && instruction.nameKey !== undefined) {
      return {
        ...instruction,
        function: next,
        nameKey: mapBinding(instruction.nameKey),
      };
    }
    return {
      ...(instruction as { op: "make-closure"; function: number }),
      function: next,
    };
  }
  const priv = instructionPriv(instruction);
  if (priv !== undefined) {
    return {
      ...(instruction as { priv: number }),
      priv: mapPriv(priv),
    } as IRInstruction;
  }

  switch (instruction.op) {
    case "load-local":
    case "get-property-local-const":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "cache-bigint-call":
      return {
        ...instruction,
        binding: mapBinding(instruction.binding),
        target: mapBinding(instruction.target),
      };
    case "get-property-local-dynamic":
      return {
        op: "get-property-local-dynamic",
        target: mapBinding(instruction.target),
        key: mapBinding(instruction.key),
      };
    case "set-property-local":
      return {
        op: "set-property-local",
        obj: mapBinding(instruction.obj),
        key: mapBinding(instruction.key),
        value: mapBinding(instruction.value),
      };
    case "prop-accum-local":
      return {
        op: "prop-accum-local",
        obj: mapBinding(instruction.obj),
        key: mapBinding(instruction.key),
        source: mapBinding(instruction.source),
        result: mapBinding(instruction.result),
        operator: instruction.operator,
      };
    case "prop-accum-const-local":
      return {
        op: "prop-accum-const-local",
        obj: mapBinding(instruction.obj),
        key: mapBinding(instruction.key),
        result: mapBinding(instruction.result),
        operator: instruction.operator,
        rhs: instruction.rhs,
      };
    case "get-property-local-const-store":
      return {
        op: "get-property-local-const-store",
        target: mapBinding(instruction.target),
        source: mapBinding(instruction.source),
        key: instruction.key,
      };
    case "store-local":
    case "store-const-local":
    case "get-property-const-local":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "load-local-optional":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "set-function-name-key":
      return { ...instruction, key: mapBinding(instruction.key) };
    case "make-method":
      return instruction.nameKey === undefined
        ? instruction
        : { ...instruction, nameKey: mapBinding(instruction.nameKey) };
    case "load-up":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "store-up":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "declare-global-lex":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "mark-const":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "refresh-binding":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "mark-tdz":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "init-binding":
    case "init-const-binding":
    case "init-undefined-binding":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "init-local-binding":
      return {
        ...instruction,
        target: mapBinding(instruction.target),
        source: mapBinding(instruction.source),
      };
    case "init-fn-name":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "inc-local":
    case "accum-const-local":
      return { ...instruction, binding: mapBinding(instruction.binding) };
    case "add-locals":
    case "accum-local":
      return {
        ...instruction,
        first: mapBinding(instruction.first),
        second: mapBinding(instruction.second),
      };
    case "accum-local-index-local":
      return {
        op: "accum-local-index-local",
        operator: instruction.operator,
        target: mapBinding(instruction.target),
        base: mapBinding(instruction.base),
        index: mapBinding(instruction.index),
      };
    case "accum-index-loop-step":
      return {
        op: "accum-index-loop-step",
        target: mapBinding(instruction.target),
        base: mapBinding(instruction.base),
        index: mapBinding(instruction.index),
        key: instruction.key,
        loop: instruction.loop,
      };
    case "accum-local-loop-step":
      return {
        op: "accum-local-loop-step",
        operator: instruction.operator,
        target: mapBinding(instruction.target),
        first: mapBinding(instruction.first),
        index: mapBinding(instruction.index),
        bound: mapBinding(instruction.bound),
        loop: instruction.loop,
      };
    case "accum-local-const-loop-step":
      return {
        op: "accum-local-const-loop-step",
        target: mapBinding(instruction.target),
        first: mapBinding(instruction.first),
        index: mapBinding(instruction.index),
        value: instruction.value,
        loop: instruction.loop,
      };
    case "accum-const-loop-step":
      return {
        op: "accum-const-loop-step",
        operator: instruction.operator,
        target: mapBinding(instruction.target),
        index: mapBinding(instruction.index),
        value: instruction.value,
        bound: mapBinding(instruction.bound),
        loop: instruction.loop,
      };
    case "accum-local-arith-loop-step":
      return {
        op: "accum-local-arith-loop-step",
        operator: instruction.operator,
        target: mapBinding(instruction.target),
        first: mapBinding(instruction.first),
        index: mapBinding(instruction.index),
        bound: mapBinding(instruction.bound),
        loop: instruction.loop,
      };
    case "accum-local-mul-const-loop-step":
      return {
        op: "accum-local-mul-const-loop-step",
        target: mapBinding(instruction.target),
        index: mapBinding(instruction.index),
        value: instruction.value,
        bound: mapBinding(instruction.bound),
        loop: instruction.loop,
      };
    case "array-index-accum-loop-step":
      return {
        op: "array-index-accum-loop-step",
        arr: mapBinding(instruction.arr),
        index: mapBinding(instruction.index),
        binding: mapBinding(instruction.binding),
        target: mapBinding(instruction.target),
        loop: instruction.loop,
      };
    case "accum-local-mul":
      return {
        op: "accum-local-mul",
        target: mapBinding(instruction.target),
        first: mapBinding(instruction.first),
        second: mapBinding(instruction.second),
      };
    case "accum-local-mul-const":
      return {
        op: "accum-local-mul-const",
        target: mapBinding(instruction.target),
        first: mapBinding(instruction.first),
        value: instruction.value,
      };
    case "accum-prop-const-local":
      return {
        op: "accum-prop-const-local",
        target: mapBinding(instruction.target),
        key: instruction.key,
        value: instruction.value,
      };
    case "accum-prop-local-local":
      return {
        op: "accum-prop-local-local",
        target: mapBinding(instruction.target),
        key: instruction.key,
        source: mapBinding(instruction.source),
      };
    case "accum-prop-const-local-sub":
    case "accum-prop-const-local-mul":
    case "accum-prop-const-local-div":
    case "accum-prop-const-local-mod":
      return {
        op: instruction.op,
        target: mapBinding(instruction.target),
        key: instruction.key,
        value: instruction.value,
      };
    case "accum-prop-local-local-sub":
    case "accum-prop-local-local-mul":
    case "accum-prop-local-local-div":
    case "accum-prop-local-local-mod":
      return {
        op: instruction.op,
        target: mapBinding(instruction.target),
        key: instruction.key,
        source: mapBinding(instruction.source),
      };
    case "accum-up-local":
      return {
        op: "accum-up-local",
        depth: instruction.depth,
        binding: mapBinding(instruction.binding),
        source: mapBinding(instruction.source),
        operator: instruction.operator,
      };
    case "accum-up-up":
      return {
        op: "accum-up-up",
        depth: instruction.depth,
        binding: mapBinding(instruction.binding),
        source: mapBinding(instruction.source),
        operator: instruction.operator,
      };
    case "sub-locals":
      return {
        ...instruction,
        first: mapBinding(instruction.first),
        second: mapBinding(instruction.second),
      };
    case "mul-locals":
    case "div-locals":
    case "mod-locals":
      return {
        ...instruction,
        first: mapBinding(instruction.first),
        second: mapBinding(instruction.second),
      };
    case "load-local2":
    case "cmp-branch":
    case "cmp-local-prop-const":
    case "inc-cmp-local":
    case "inc-cmp-local-prop-const":
      // 条件跳转的块目标不属于任何需要平移的命名空间：块编号是函数内的，
      // 重定位只搬函数 / 绑定 / 私有名。
      return {
        ...instruction,
        first: mapBinding(instruction.first),
        second: mapBinding(instruction.second),
      };
    case "cmp-local-const":
      return {
        ...instruction,
        first: mapBinding(instruction.first),
      };
    case "copy-local":
      return {
        ...instruction,
        source: mapBinding(instruction.source),
        target: mapBinding(instruction.target),
      };
    case "iterator-is-fast":
    case "iterator-next-fast-branch":
      return {
        ...instruction,
        iterator: mapBinding(instruction.iterator),
      };
    case "iterator-next-branch":
    case "iterator-next-slow-branch":
      return {
        ...instruction,
        iterator: mapBinding(instruction.iterator),
        next: mapBinding(instruction.next),
      };
    case "for-in-step":
      return {
        ...instruction,
        obj: mapBinding(instruction.obj),
        keys: mapBinding(instruction.keys),
        index: mapBinding(instruction.index),
        key: mapBinding(instruction.key),
      };
    case "iterator-step-value":
    case "iterator-init":
    case "iterator-close-if-not-done":
      return {
        ...instruction,
        iterator: mapBinding(instruction.iterator),
        done: mapBinding(instruction.done),
      };
    default:
      return instruction;
  }
}

/**
 * 把多组 IR 重定位到互不重叠的 ID 空间，并按新函数 id 升序展开。
 *
 * 新函数 id 连续且从 0 开始，与函数表下标一一对应（编译器按数组顺序建表，
 * 指令里的函数索引就是该下标）。
 */
export function relocateFunctionGroups(
  groups: readonly (readonly FunctionIR[])[],
): RelocationResult {
  const offsets: Offsets = { functionDelta: 0, bindingDelta: 0, privDelta: 0 };
  const relocated: FunctionIR[] = [];
  const rootIds: number[] = [];

  for (const group of groups) {
    const { maxFunctionId, minFunctionId, maxBinding, maxPriv } =
      groupExtents(group);
    const functionCount = maxFunctionId - minFunctionId + 1;

    const functionDelta = offsets.functionDelta - minFunctionId;
    const bindingDelta = offsets.bindingDelta;
    const privDelta = offsets.privDelta;
    // 临时绑定 ID 的布局是 TEMP_BASE + 函数id * MAX_TEMP_SLOTS + 槽位号，
    // 因此整体平移量是函数平移量乘以跨度，而不是简单相加。
    const tempDelta = functionDelta * MAX_TEMP_SLOTS;
    const mapBinding = (id: BindingId): BindingId =>
      isTempBinding(id) ? id + tempDelta : id + bindingDelta;

    for (const ir of [...group].sort((a, b) => a.id - b.id)) {
      const id = ir.id + functionDelta;
      if (id !== relocated.length) {
        throw new Error(
          `IR relocation error: function id ${id} does not match table index ${relocated.length}`,
        );
      }
      relocated.push({
        ...ir,
        id,
        params: ir.params.map(mapBinding),
        locals: ir.locals.map(mapBinding),
        blocks: ir.blocks.map((block) => ({
          ...block,
          instructions: block.instructions.map((instruction) =>
            remapInstruction(
              instruction,
              mapBinding,
              (fn) => fn + functionDelta,
              (p) => p + privDelta,
            ),
          ),
        })),
      });
    }

    // 组内函数 id 从 minFunctionId 起连续，根函数即 id 最小的那个。
    rootIds.push(minFunctionId + functionDelta);

    offsets.functionDelta += functionCount;
    offsets.bindingDelta += maxBinding + 1;
    offsets.privDelta += maxPriv + 1;
  }

  return { irs: relocated, rootIds };
}
