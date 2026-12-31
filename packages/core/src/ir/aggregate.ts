/**
 * 局部字面量聚合标量替换（标量替换优化）。
 *
 * 形态：
 *   const obj = { a: expr1, b: expr2 };
 *   ... 只通过常量属性读取 obj.a / obj.b ...
 *
 * 以及：
 *   const arr = [expr1, expr2] / [...[expr1, expr2]];
 *   ... 只通过常量下标读取 arr[0] / arr[1]，
 *   或稠密数组字面量的 arr.length ...
 *
 * 编译期证明绑定不逃逸（未被捕获、唯一写入为初始化、全部读取都是静态
 * 属性 / 下标访问）后，去掉对象 / 数组分配与属性读取，把各字段值直接落到
 * 临时槽，读取改成读对应临时槽。后续常量传播 / 指令融合会继续合并。
 *
 * 数组展开 `[...[a, b]]` 还涉及迭代器协议：如果 Array.prototype[Symbol.iterator]
 * 被改写，展开结果可能来自自定义迭代器。替换后的实现保留一条运行时守卫
 * 指令（`resolve-array-spread`）：默认迭代器时栈上的元素值原样保留；被篡改
 * 时按原语义构造内层数组并展开，再把结果前 N 个下标值写回栈上。
 */

import type { BindingId } from "../analysis/binding.js";
import type { Constant } from "../bytecode/container.js";
import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type BlockId,
  type FunctionIR,
  type IRInstruction,
} from "./nodes.js";
import { slotAccess } from "./slots.js";
import { stackEffect } from "./verifier.js";

type RefKind = "use" | "write" | "mark" | "other";

interface BindingRef {
  readonly kind: RefKind;
  readonly block: BasicBlock;
  readonly index: number;
}

interface ReadSite {
  readonly block: BasicBlock;
  readonly index: number;
  readonly key: string;
}

interface Candidate {
  readonly block: BasicBlock;
  readonly kind: "object" | "array";
  readonly makeIndex: number;
  readonly initIndex: number;
  readonly spreadIndex: number | undefined;
  readonly binding: BindingId;
  readonly count: number;
  reads: ReadSite[];
  marks: BindingRef[];
  valid: boolean;
}

interface StackEntry {
  readonly index: number;
  isConst: boolean;
  constValue?: Constant;
}

interface Pending {
  readonly candidate: Candidate;
  readonly keyIndices: number[];
  readonly keys: string[];
}

/** 属性键规范化为字符串：对象字面量键与读取键都按 ToPropertyKey 的字符串形态比较。 */
function canonicalKey(value: Constant): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "bigint") return String(value);
  return undefined;
}

function collectBindingRefs(
  ir: FunctionIR,
  wanted: ReadonlySet<BindingId>,
): Map<BindingId, BindingRef[]> {
  const refs = new Map<BindingId, BindingRef[]>();
  const add = (
    kind: RefKind,
    binding: BindingId,
    block: BasicBlock,
    index: number,
  ): void => {
    if (!wanted.has(binding)) return;
    let list = refs.get(binding);
    if (!list) refs.set(binding, (list = []));
    list.push({ kind, block, index });
  };
  for (const block of ir.blocks) {
    for (let i = 0; i < block.instructions.length; i++) {
      const ins = block.instructions[i]!;
      const access = slotAccess(ins);
      if (access) {
        for (const binding of access.defs) add("write", binding, block, i);
        for (const binding of access.uses) add("use", binding, block, i);
      }
      switch (ins.op) {
        case "mark-tdz":
        case "mark-const":
        case "refresh-binding":
          add("mark", ins.binding, block, i);
          break;
        case "init-fn-name":
        case "declare-global-lex":
        case "load-up":
        case "store-up":
          add("other", ins.binding, block, i);
          break;
        default:
          break;
      }
    }
  }
  return refs;
}

/** 校验候选绑定的全部引用：唯一写入是初始化，所有读取都是静态属性 / 下标访问。 */
function validateCandidate(
  candidate: Candidate,
  refs: BindingRef[] | undefined,
  captured: ReadonlySet<BindingId>,
  params: ReadonlySet<BindingId>,
  locals: ReadonlySet<BindingId>,
): boolean {
  if (captured.has(candidate.binding)) return false;
  if (params.has(candidate.binding)) return false;
  if (!locals.has(candidate.binding)) return false;
  if (!refs) return false;
  const reads: ReadSite[] = [];
  const marks: BindingRef[] = [];
  let writes = 0;
  for (const ref of refs) {
    if (ref.kind === "write") {
      if (ref.block !== candidate.block || ref.index !== candidate.initIndex) {
        return false;
      }
      writes++;
      continue;
    }
    if (ref.kind === "mark") {
      marks.push(ref);
      continue;
    }
    if (ref.kind !== "use") return false;
    // 读取必须与初始化在同一基本块、位于初始化之后，并构成
    // `load-local B; push-const key; get-property` 的静态读取形状。
    if (ref.block !== candidate.block || ref.index <= candidate.initIndex) {
      return false;
    }
    const instructions = ref.block.instructions;
    const load = instructions[ref.index];
    const keyIns = instructions[ref.index + 1];
    const getIns = instructions[ref.index + 2];
    if (
      load?.op !== "load-local" ||
      load.binding !== candidate.binding ||
      keyIns?.op !== "push-const" ||
      getIns?.op !== "get-property"
    ) {
      return false;
    }
    const key = canonicalKey(keyIns.value);
    if (key === undefined) return false;
    reads.push({ block: ref.block, index: ref.index, key });
  }
  if (writes !== 1) return false;
  candidate.reads = reads;
  candidate.marks = marks;
  return true;
}

/**
 * 对基本块按原始指令序列模拟操作数栈，找出有效的 `make-object` / `make-array`
 * 操作数来源，并验证各字段键与读取键是否对应。
 */
function simulateBlock(
  block: BasicBlock,
  candidates: ReadonlyMap<number, Candidate>,
): Pending[] | undefined {
  const stack: StackEntry[] = [];
  const pending: Pending[] = [];
  for (let i = 0; i < block.instructions.length; i++) {
    const ins = block.instructions[i]!;
    if (ins.op === "push-const") {
      stack.push({ index: i, isConst: true, constValue: ins.value });
      continue;
    }
    const effect = stackEffect(ins);
    if (
      ins.op === "make-object" ||
      ins.op === "make-object-keys" ||
      ins.op === "make-array"
    ) {
      const candidate = candidates.get(i);
      if (candidate) {
        if (ins.op === "make-object-keys") {
          const need = candidate.count;
          if (stack.length < need) return undefined;
          const keys = [...ins.keys];
          const keySet = new Set(keys);
          if (candidate.reads.every((read) => keySet.has(read.key))) {
            pending.push({ candidate, keyIndices: [], keys });
          }
        } else if (ins.op === "make-object") {
          const need = candidate.count * 2;
          if (stack.length < need) return undefined;
          const keyIndices: number[] = [];
          const keys: string[] = [];
          let ok = true;
          for (let j = 0; j < candidate.count; j++) {
            const keyEntry = stack[stack.length - need + j * 2]!;
            const propIns = block.instructions[keyEntry.index];
            if (
              !keyEntry.isConst ||
              keyEntry.constValue === undefined ||
              propIns?.op !== "push-const"
            ) {
              ok = false;
              break;
            }
            const key = canonicalKey(keyEntry.constValue);
            if (key === undefined) {
              ok = false;
              break;
            }
            keyIndices.push(keyEntry.index);
            keys.push(key);
          }
          if (ok) {
            const keySet = new Set(keys);
            if (candidate.reads.every((read) => keySet.has(read.key))) {
              pending.push({ candidate, keyIndices, keys });
            }
          }
        } else {
          if (stack.length < candidate.count) return undefined;
          const keys: string[] = [];
          for (let j = 0; j < candidate.count; j++) keys.push(String(j));
          const keySet = new Set(keys);
          // 稠密数组字面量（非展开形态）的长度恒为元素个数；展开形态被篡改
          // 迭代器时结果长度可能不同，不能折叠 .length。
          const allowsLength = candidate.spreadIndex === undefined;
          if (
            candidate.reads.every(
              (read) =>
                keySet.has(read.key) || (allowsLength && read.key === "length"),
            )
          ) {
            pending.push({ candidate, keyIndices: [], keys });
          }
        }
      }
    }
    if (effect > 0) {
      for (let j = 0; j < effect; j++) {
        stack.push({ index: i, isConst: false });
      }
    } else if (effect < 0) {
      if (stack.length < -effect) return undefined;
      stack.length += effect;
      // 净效果为负的指令可能把操作数替换成计算结果（如二元运算 / MAKE_OBJECT），
      // 留在栈顶的旧条目不能继续视为常量键。
      const top = stack[stack.length - 1];
      if (top) {
        top.isConst = false;
        top.constValue = undefined;
      }
    } else {
      // 净效应为 0 的指令可能改写栈顶值（属性读取 / 一元运算 / 转换等）；
      // 只影响栈顶的常量标记，被压在下方的键不受影响。
      const top = stack[stack.length - 1];
      if (top) {
        top.isConst = false;
        top.constValue = undefined;
      }
    }
  }
  return pending;
}

export function scalarizeLocalAggregates(
  ir: FunctionIR,
  captured: ReadonlySet<BindingId>,
): FunctionIR {
  const candidates: Candidate[] = [];
  for (const block of ir.blocks) {
    const instructions = block.instructions;
    for (let i = 0; i < instructions.length; i++) {
      const ins = instructions[i]!;
      let kind: "object" | "array";
      let count: number;
      let initIndex: number;
      let spreadIndex: number | undefined;
      if (ins.op === "make-object") {
        kind = "object";
        count = ins.count;
        initIndex = i + 1;
      } else if (ins.op === "make-object-keys") {
        kind = "object";
        count = ins.keys.length;
        initIndex = i + 1;
      } else if (ins.op === "make-array") {
        kind = "array";
        count = ins.count;
        if (instructions[i + 1]?.op === "spread-to-array") {
          spreadIndex = i + 1;
          initIndex = i + 2;
        } else {
          initIndex = i + 1;
        }
      } else {
        continue;
      }
      const init = instructions[initIndex];
      if (!init || init.op !== "init-binding" || count <= 0) continue;
      candidates.push({
        block,
        kind,
        makeIndex: i,
        initIndex,
        spreadIndex,
        binding: init.binding,
        count,
        reads: [],
        marks: [],
        valid: false,
      });
    }
  }
  if (candidates.length === 0) return ir;

  const wanted = new Set<BindingId>();
  for (const candidate of candidates) wanted.add(candidate.binding);
  const refs = collectBindingRefs(ir, wanted);
  const params = new Set(ir.params);
  const locals = new Set(ir.locals);
  for (const candidate of candidates) {
    candidate.valid = validateCandidate(
      candidate,
      refs.get(candidate.binding),
      captured,
      params,
      locals,
    );
  }
  if (!candidates.some((c) => c.valid)) return ir;

  const prefix = TEMP_BINDING_BASE + ir.id * 0x10000;
  let nextTempIndex = 0;
  for (const id of ir.locals) {
    if (id >= prefix && id < prefix + 0x10000) {
      nextTempIndex = Math.max(nextTempIndex, id - prefix + 1);
    }
  }
  const addedLocals: BindingId[] = [];
  const allocateTemp = (): BindingId => {
    const id = prefix + nextTempIndex++;
    addedLocals.push(id);
    return id;
  };

  const blockResults = new Map<BlockId, IRInstruction[]>();
  const markSkips = new Map<BlockId, Set<number>>();
  let appliedAny = false;

  for (const block of ir.blocks) {
    const validMap = new Map<number, Candidate>();
    for (const candidate of candidates) {
      if (candidate.block === block && candidate.valid) {
        validMap.set(candidate.makeIndex, candidate);
      }
    }
    if (validMap.size === 0) continue;
    const pending = simulateBlock(block, validMap);
    if (pending === undefined || pending.length === 0) continue;

    const skips = new Set<number>();
    const replacements = new Map<number, IRInstruction[]>();
    for (const item of pending) {
      const { candidate, keys } = item;
      appliedAny = true;
      for (const mark of candidate.marks) {
        if (mark.block === block) {
          skips.add(mark.index);
        } else {
          let set = markSkips.get(mark.block.id);
          if (!set) markSkips.set(mark.block.id, (set = new Set()));
          set.add(mark.index);
        }
      }
      const temps: BindingId[] = [];
      const keyToTemp = new Map<string, BindingId>();
      for (let i = 0; i < candidate.count; i++) {
        const temp = allocateTemp();
        temps.push(temp);
        // 重复键：后写入的属性值覆盖前者，读取映射到最后一个值。
        keyToTemp.set(keys[i]!, temp);
      }
      for (const keyIndex of item.keyIndices) skips.add(keyIndex);
      skips.add(candidate.makeIndex);
      if (candidate.spreadIndex !== undefined) {
        replacements.set(candidate.spreadIndex, [
          { op: "resolve-array-spread", count: candidate.count },
        ]);
      }
      const stores: IRInstruction[] = [];
      for (let i = candidate.count - 1; i >= 0; i--) {
        stores.push({ op: "store-local", binding: temps[i]! });
      }
      replacements.set(candidate.initIndex, stores);
      for (const read of candidate.reads) {
        if (read.block !== block) continue;
        if (
          candidate.kind === "array" &&
          candidate.spreadIndex === undefined &&
          read.key === "length"
        ) {
          replacements.set(read.index, [
            { op: "push-const", value: candidate.count },
          ]);
        } else {
          const temp = keyToTemp.get(read.key)!;
          replacements.set(read.index, [{ op: "load-local", binding: temp }]);
        }
        skips.add(read.index + 1);
        skips.add(read.index + 2);
      }
    }
    const instructions: IRInstruction[] = [];
    for (let i = 0; i < block.instructions.length; i++) {
      if (skips.has(i)) continue;
      const replacement = replacements.get(i);
      if (replacement) {
        for (const ins of replacement) instructions.push(ins);
        continue;
      }
      instructions.push(block.instructions[i]!);
    }
    blockResults.set(block.id, instructions);
  }
  if (!appliedAny) return ir;

  return {
    ...ir,
    locals: addedLocals.length > 0 ? [...ir.locals, ...addedLocals] : ir.locals,
    blocks: ir.blocks.map((block) => {
      const existing = blockResults.get(block.id);
      if (existing) return { ...block, instructions: existing };
      const markSet = markSkips.get(block.id);
      if (!markSet || markSet.size === 0) return block;
      return {
        ...block,
        instructions: block.instructions.filter(
          (_, index) => !markSet.has(index),
        ),
      };
    }),
  };
}
