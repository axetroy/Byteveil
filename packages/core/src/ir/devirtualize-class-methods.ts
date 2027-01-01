/**
 * 类方法虚调用消除 / 内联（第二阶段）。
 *
 * 当编译期能证明某个局部绑定必然是某个类的实例（`const q = new Square(...)`），
 * 且其调用的方法是单块单 return 的小方法、不使用 super / 私有成员 / home，
 * 就把 `q.method(...)` 在调用点展开，`this` 替换为 `q`，避免属性查找与帧创建。
 *
 * 保守策略：无法证明时一律保留原 IR，不插入运行时守卫。
 */

import type { BindingId } from "../analysis/binding.js";
import type { Constant } from "../bytecode/container.js";
import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type FunctionIR,
  type IRInstruction,
} from "./nodes.js";
import { instructionBindings, remapInstruction } from "./relocate.js";
import { slotAccess } from "./slots.js";
import { linearStackResult } from "./stack-flow.js";
import { stackEffect } from "./verifier.js";
import {
  buildClassMethodTable,
  lookupClassMethod,
  scanClassBindings,
} from "./class-method-table.js";
import {
  findGetterSite,
  findSetterSite,
  type AccessorSite,
} from "./devirtualize-accessors.js";

interface SiteData {
  blockIndex: number;
  index?: number;
  receiverBinding: BindingId;
  methodIr: FunctionIR;
  variant?: string;
  receiverLoadIndex: number;
  argStart: number;
  callIndex: number;
  targetBinding?: BindingId;
  valueBinding?: BindingId;
  valueConst?: Constant;
  propertyName?: string;
}

const MAX_BODY_INSTRUCTIONS = 24;
const MAX_BODY_BLOCKS = 1;

function isInlineableMethod(ir: FunctionIR): boolean {
  if (ir.async || ir.generator || ir.derived) return false;
  if (ir.hasNestedFunction) return false;
  if (ir.blocks.length !== MAX_BODY_BLOCKS) return false;
  const block = ir.blocks[0]!;
  if (block.handler !== undefined || block.finallyHandler !== undefined)
    return false;
  if (block.terminator.op !== "return") return false;
  if (ir.params.length > 4) return false;
  for (const ins of block.instructions) {
    if (ins.op === "load-this") continue;
    if (ins.op === "load-home" || ins.op === "load-dynamic-home") return false;
    if (ins.op === "brand-check") return false;
    if (
      ins.op === "get-priv" ||
      ins.op === "set-priv" ||
      ins.op === "init-priv" ||
      ins.op === "get-priv-static" ||
      ins.op === "set-priv-static" ||
      ins.op === "init-priv-static" ||
      ins.op === "has-priv"
    )
      return false;
    if (
      ins.op === "load-arguments" ||
      ins.op === "store-up" ||
      ins.op === "make-closure" ||
      ins.op === "make-class" ||
      ins.op === "make-derived-class" ||
      ins.op === "make-method"
    )
      return false;
  }
  if (block.instructions.length > MAX_BODY_INSTRUCTIONS) return false;
  return true;
}

/**
 * 方法体内的 `load-up` 在展开到调用者后要改成 `load-local`，只有深度为 1
 * 且对应绑定确实属于调用者本帧时才可解析，否则保留原调用。
 */
function methodResolvableIn(methodIr: FunctionIR, caller: FunctionIR): boolean {
  const block = methodIr.blocks[0]!;
  for (const ins of block.instructions) {
    if (ins.op !== "load-up") continue;
    if (ins.depth !== 1) return false;
    if (
      !caller.locals.includes(ins.binding) &&
      !caller.params.includes(ins.binding)
    )
      return false;
  }
  return true;
}

interface StackSlot {
  index: number;
  binding?: BindingId;
  originIndex?: number; // for dup'd locals, original load-local index
  devirtualizable?: {
    receiverBinding: BindingId;
    methodName: string;
    receiverLoadIndex: number;
  };
}

interface Site {
  receiverBinding: BindingId;
  methodName: string;
  methodIr: FunctionIR;
  receiverLoadIndex: number;
  callIndex: number;
  argStart: number; // first arg instruction index
  blockIndex: number;
}

function findSite(
  ir: FunctionIR,
  classBindingToCtor: Map<BindingId, number>,
  instanceBindingToClassBinding: Map<BindingId, BindingId>,
  table: Map<number, Map<string, number>>,
  superTable: Map<number, number>,
  byId: Map<number, FunctionIR>,
): Site | undefined {
  for (let bi = 0; bi < ir.blocks.length; bi++) {
    const block = ir.blocks[bi]!;

    const list = block.instructions;
    const stack: StackSlot[] = [];
    // track devirtualizable method slots
    for (let i = 0; i < list.length; i++) {
      const ins = list[i]!;
      if (ins.op === "load-local") {
        stack.push({ index: i, binding: ins.binding, originIndex: i });
        continue;
      }
      if (ins.op === "load-local2") {
        stack.push({ index: i, binding: ins.first, originIndex: i });
        stack.push({ index: i, binding: ins.second, originIndex: i });
        continue;
      }
      if (ins.op === "dup") {
        if (stack.length > 0) {
          const top = stack[stack.length - 1]!;
          stack.push({
            index: i,
            binding: top.binding,
            originIndex: top.originIndex,
          });
        }
        continue;
      }
      if (ins.op === "push-const") {
        stack.push({ index: i, binding: undefined });
        continue;
      }
      if (ins.op === "get-property" || ins.op === "get-property-const") {
        const isConst = ins.op === "get-property-const";
        const need = isConst ? 1 : 2;

        if (stack.length >= need) {
          const objSlot = stack[stack.length - need]!;
          let keyStr: string | undefined;
          if (isConst) keyStr = String(ins.key);
          else {
            const keySlot = stack[stack.length - 1]!;
            if (
              list[keySlot.index]?.op === "push-const" &&
              typeof (list[keySlot.index] as { value?: unknown }).value ===
                "string"
            )
              keyStr = String(
                (list[keySlot.index] as { value?: unknown }).value,
              );
          }
          let dev: StackSlot["devirtualizable"] = undefined;
          if (
            keyStr !== undefined &&
            objSlot.binding !== undefined &&
            instanceBindingToClassBinding.has(objSlot.binding)
          ) {
            const classBinding = instanceBindingToClassBinding.get(
              objSlot.binding,
            )!;
            const ctorId = classBindingToCtor.get(classBinding);
            if (ctorId !== undefined) {
              const methodFnId = lookupClassMethod(
                table,
                ctorId,
                keyStr,
                (id) => superTable.get(id),
              );
              if (methodFnId !== undefined) {
                const methodIr = byId.get(methodFnId);
                if (
                  methodIr &&
                  isInlineableMethod(methodIr) &&
                  methodResolvableIn(methodIr, ir)
                ) {
                  dev = {
                    receiverBinding: objSlot.binding,
                    methodName: keyStr,
                    receiverLoadIndex: objSlot.originIndex ?? objSlot.index,
                  };
                }
              }
            }
          }

          stack.length -= need;
          stack.push({
            index: i,
            binding: undefined,
            devirtualizable: dev,
            originIndex: objSlot.originIndex,
          });
        }
        continue;
      }
      if (ins.op === "call") {
        const argc = ins.argc;
        if (stack.length >= argc + 1) {
          const calleeSlot = stack[stack.length - 1 - argc];
          if (calleeSlot?.devirtualizable) {
            const dev = calleeSlot.devirtualizable;
            // argStart = index after get-property that produced callee? We'll set to calleeSlot.index+1
            // find argStart: the instruction after the get-property that created calleeSlot
            // We stored calleeSlot.index = get-property index. args start at get-property index + 1.
            const argStart = calleeSlot.index + 1;
            // 内联会丢弃 [receiverLoadIndex, argStart) 区间；若其中含写入绑定等有副作用的
            // 指令（例如接收者副本被前面的 store-local 保存），直接内联会误删它，
            // 从而留下对未初始化临时槽的读取。遇到这种形状保守跳过该调用点。
            let droppable = true;
            for (let k = dev.receiverLoadIndex + 1; k < argStart; k++) {
              const dropped = list[k];
              if (!dropped) {
                droppable = false;
                break;
              }
              if (
                dropped.op === "dup" ||
                dropped.op === "pop" ||
                dropped.op === "push-const"
              ) {
                continue;
              }
              if (
                (dropped.op === "get-property" ||
                  dropped.op === "get-property-const") &&
                k === calleeSlot.index
              ) {
                continue;
              }
              droppable = false;
              break;
            }
            if (!droppable) {
              // 继续扫描后续指令，让栈状态自然推进。
              stack.length = Math.max(0, stack.length - argc);
              if (stack.length > 0) stack[stack.length - 1] = { index: i };
              continue;
            }
            return {
              receiverBinding: dev.receiverBinding,
              methodName: dev.methodName,
              methodIr: byId.get(
                lookupClassMethod(
                  table,
                  classBindingToCtor.get(
                    instanceBindingToClassBinding.get(dev.receiverBinding)!,
                  )!,
                  dev.methodName,
                  (id) => superTable.get(id),
                )!,
              )!,
              receiverLoadIndex: dev.receiverLoadIndex,
              callIndex: i,
              argStart,
              blockIndex: bi,
            };
          }
        }
        // update stack
        const argc2 = ins.argc;
        stack.length = Math.max(0, stack.length - argc2);
        if (stack.length > 0) stack[stack.length - 1] = { index: i };
        continue;
      }
      const isStore =
        ins.op === "store-local" ||
        ins.op === "store-const-local" ||
        ins.op === "init-binding" ||
        ins.op === "init-const-binding" ||
        ins.op === "init-local-binding" ||
        ins.op === "init-undefined-binding";
      const effect = stackEffect(ins);
      if (effect > 0) {
        for (let j = 0; j < effect; j++)
          stack.push({ index: i, binding: undefined });
      } else {
        if (effect < 0) {
          stack.length = Math.max(0, stack.length + effect);
        }
        if (!isStore && stack.length > 0)
          stack[stack.length - 1] = { index: i };
      }
      if (stack.length > 256) return undefined;
    }
  }
  return undefined;
}

export function devirtualizeClassMethods(
  ir: FunctionIR,
  allIrs: readonly FunctionIR[],
  _captured: ReadonlySet<BindingId>,
): FunctionIR {
  if (ir.async || ir.generator) return ir;

  const byId = new Map<number, FunctionIR>();
  for (const f of allIrs) byId.set(f.id, f);

  // 1. class binding -> ctor id
  const classBindingToCtor = scanClassBindings(allIrs).bindingToCtor;

  // super map from methods
  const superTable = new Map<number, number>();
  for (const f of allIrs) {
    if (f.isClassMethod && f.owningClassConstructorId !== undefined) {
      if (f.owningClassSuperConstructorId !== undefined) {
        superTable.set(
          f.owningClassConstructorId,
          f.owningClassSuperConstructorId,
        );
      }
    }
  }

  const table = buildClassMethodTable(allIrs);

  // 2. instance binding -> class binding
  // Need to run per-ir because instance bindings are per-function.
  // We'll compute inside the loop for the current ir.

  let current = ir;
  let changed = true;
  let guard = 0;
  while (changed && guard < 8) {
    guard++;
    changed = false;

    // compute instance map for current
    const defCounts = new Map<BindingId, number>();
    for (const block of current.blocks) {
      for (const ins of block.instructions) {
        const access = slotAccess(ins);
        if (!access) continue;
        for (const def of access.defs) {
          defCounts.set(def, (defCounts.get(def) ?? 0) + 1);
        }
      }
    }
    const instanceBindingToClassBinding = new Map<BindingId, BindingId>();
    for (const block of current.blocks) {
      const list = block.instructions;
      const stack: { binding?: BindingId }[] = [];
      let pending: BindingId | undefined;
      for (let i = 0; i < list.length; i++) {
        const ins = list[i]!;
        if (ins.op === "load-local") {
          stack.push({ binding: ins.binding });
          continue;
        }
        if (ins.op === "load-local2") {
          stack.push({ binding: ins.first });
          stack.push({ binding: ins.second });
          continue;
        }
        if (ins.op === "push-const") {
          stack.push({ binding: undefined });
          continue;
        }
        if (ins.op === "dup") {
          if (stack.length > 0) stack.push({ ...stack[stack.length - 1] });
          continue;
        }
        if (ins.op === "construct") {
          const argc = ins.argc;
          if (stack.length >= argc + 1) {
            const calleeSlot = stack[stack.length - 1 - argc];
            if (
              calleeSlot?.binding !== undefined &&
              classBindingToCtor.has(calleeSlot.binding)
            ) {
              pending = calleeSlot.binding;
            } else {
              pending = undefined;
            }
          } else {
            pending = undefined;
          }
          // pop args + callee, push result
          stack.length = Math.max(0, stack.length - (argc + 1));
          stack.push({ binding: undefined });
          continue;
        }
        if (ins.op === "get-property" || ins.op === "get-property-const") {
          const need = ins.op === "get-property-const" ? 1 : 2;
          if (stack.length >= need) {
            stack.length -= need;
            stack.push({ binding: undefined });
          }
          continue;
        }
        if (ins.op === "call") {
          const argc = ins.argc;
          stack.length = Math.max(0, stack.length - (argc + 1));
          stack.push({ binding: undefined });
          continue;
        }
        if (ins.op === "copy-local") {
          // 内联后的方法体会先把接收者搬到临时槽再使用；单次定义的临时槽
          // 仍是同一实例的别名，继续参与虚调用解析。
          const aliased = instanceBindingToClassBinding.get(ins.source);
          if (
            aliased !== undefined &&
            ins.target >= TEMP_BINDING_BASE &&
            (defCounts.get(ins.target) ?? 0) === 1
          ) {
            instanceBindingToClassBinding.set(ins.target, aliased);
          }
        } else if (ins.op === "store-local" || ins.op === "init-binding") {
          if (ins.binding >= TEMP_BINDING_BASE) {
            const top =
              stack.length > 0 ? stack[stack.length - 1]!.binding : undefined;
            const aliased =
              top !== undefined
                ? instanceBindingToClassBinding.get(top)
                : undefined;
            if (
              aliased !== undefined &&
              (defCounts.get(ins.binding) ?? 0) === 1
            ) {
              instanceBindingToClassBinding.set(ins.binding, aliased);
            }
          }
        }
        const isStore =
          ins.op === "store-local" ||
          ins.op === "store-const-local" ||
          ins.op === "init-binding" ||
          ins.op === "init-const-binding" ||
          ins.op === "init-local-binding" ||
          ins.op === "init-undefined-binding";
        const effect = stackEffect(ins);
        if (effect > 0) {
          for (let j = 0; j < effect; j++) stack.push({ binding: undefined });
        } else if (effect < 0) {
          stack.length = Math.max(0, stack.length + effect);
          if (!isStore && stack.length > 0)
            stack[stack.length - 1] = { binding: undefined };
        } else {
          if (!isStore && stack.length > 0)
            stack[stack.length - 1] = { binding: undefined };
        }
        // pending handling on store/init
        if (pending !== undefined) {
          if (
            ins.op === "mark-tdz" ||
            ins.op === "mark-const" ||
            ins.op === "refresh-binding" ||
            ins.op === "prologue-end"
          ) {
            // keep pending
          } else {
            let b: BindingId | undefined;
            if (
              ins.op === "store-local" ||
              ins.op === "store-const-local" ||
              ins.op === "init-binding" ||
              ins.op === "init-const-binding"
            )
              b = ins.binding;
            else if (ins.op === "init-local-binding") b = ins.target;
            if (b !== undefined) {
              instanceBindingToClassBinding.set(b, pending);
              pending = undefined;
            } else {
              // non-store instruction breaks pending
              pending = undefined;
            }
          }
        }
        if (stack.length > 256) break;
      }
    }

    const methodSite = findSite(
      current,
      classBindingToCtor,
      instanceBindingToClassBinding,
      table,
      superTable,
      byId,
    );
    const getterSite = findGetterSite(
      current,
      classBindingToCtor,
      instanceBindingToClassBinding,
      table,
      superTable,
      byId,
    );
    const setterSite = findSetterSite(
      current,
      classBindingToCtor,
      instanceBindingToClassBinding,
      table,
      superTable,
      byId,
    );
    const candidates: {
      kind: string;
      blockIndex: number;
      index: number;
      data: Site | AccessorSite;
    }[] = [];
    if (methodSite)
      candidates.push({
        kind: "method",
        blockIndex: methodSite.blockIndex,
        index: methodSite.callIndex,
        data: methodSite,
      });
    if (getterSite)
      candidates.push({
        kind: "getter",
        blockIndex: getterSite.blockIndex,
        index: getterSite.index,
        data: getterSite,
      });
    if (setterSite)
      candidates.push({
        kind: "setter",
        blockIndex: setterSite.blockIndex,
        index: setterSite.index,
        data: setterSite,
      });
    if (candidates.length === 0) break;
    candidates.sort((a, b) =>
      a.blockIndex !== b.blockIndex
        ? a.blockIndex - b.blockIndex
        : a.index - b.index,
    );
    const chosen = candidates[0]!;

    // 统一的临时槽分配（方法 / 访问器共用）。
    const slotPrefix = TEMP_BINDING_BASE + current.id * 0x10000;
    let nextTempIndex = 0;
    const consider = (id: BindingId) => {
      if (id >= slotPrefix && id < slotPrefix + 0x10000) {
        nextTempIndex = Math.max(nextTempIndex, id - slotPrefix + 1);
      }
    };
    // 为兼容后续代码，把 chosen.data 解构到 site 变量。
    const site = chosen.data as unknown as SiteData;
    const receiverBinding: BindingId = site.receiverBinding;
    const methodIr: FunctionIR = site.methodIr;
    for (const id of current.locals) consider(id);
    for (const b of current.blocks) {
      for (const ins of b.instructions) {
        for (const id of instructionBindings(ins)) consider(id);
      }
    }
    const allocated: BindingId[] = [];
    const allocateTemp = (): BindingId => {
      const id = slotPrefix + nextTempIndex++;
      allocated.push(id);
      return id;
    };
    const paramTemps: BindingId[] = [];
    const bindingMap = new Map<BindingId, BindingId>();
    for (const param of methodIr.params) {
      const temp = allocateTemp();
      paramTemps.push(temp);
      bindingMap.set(param, temp);
    }
    for (const local of methodIr.locals) {
      if (!bindingMap.has(local)) bindingMap.set(local, allocateTemp());
    }
    const calleeBlock = methodIr.blocks[0]!;
    for (const ins of calleeBlock.instructions) {
      for (const b of instructionBindings(ins)) {
        if (!bindingMap.has(b) && b >= TEMP_BINDING_BASE) {
          bindingMap.set(b, allocateTemp());
        }
      }
    }
    const mapBinding = (id: BindingId): BindingId => bindingMap.get(id) ?? id;

    // setter 的值参数：优先复用已有值绑定；常量值则分配临时槽初始化。
    const gs = site;
    if (chosen.kind === "setter" && gs.variant === "sp-const-local") {
      const valueTemp = allocateTemp();
      bindingMap.set(methodIr.params[0]!, valueTemp);
      // 重新映射 body（bindingMap 已更新）。
      // bodyIns 已生成，需重新生成以使用新映射。
    }
    // 重新生成 bodyIns 以反映 bindingMap 最终状态。
    const rewriteBodyIns = (): IRInstruction[] =>
      calleeBlock.instructions.map((ins) => {
        if (ins.op === "load-this") {
          return { op: "load-local", binding: receiverBinding };
        }
        if (ins.op === "load-up") {
          // 已由 methodResolvableIn 保证 depth === 1 且绑定属于调用者。
          return { op: "load-local", binding: ins.binding };
        }
        return remapInstruction(
          ins,
          mapBinding,
          (fn) => fn,
          (priv) => priv,
        );
      });
    const finalBodyIns: IRInstruction[] = rewriteBodyIns();
    // setter 展开后原调用点（set-property-* / set-property）栈净效应为 0；
    // 隐式返回 undefined 的构造器体净效应 0，显式返回值时净效应 1，需要 pop 丢弃。
    const setterPop = (
      body: readonly IRInstruction[],
    ): IRInstruction[] | undefined => {
      let effect = 0;
      for (const ins of body) effect += stackEffect(ins);
      if (effect === 0) return [];
      if (effect === 1) return [{ op: "pop" }];
      return undefined;
    };

    // 单块方法体的返回值可能留在栈上（显式 return 表达式），也可能不压栈
    // （`return;` 或隐式结束的 void 方法）。内联到表达式位置时必须补齐
    // undefined，否则调用点少一个栈值，后续运算会栈下溢。
    const bodyResultEffect = linearStackResult(finalBodyIns);
    const resultIns: IRInstruction[] =
      bodyResultEffect === 0 ? [{ op: "push-undefined" }] : [];

    let newInstructions: IRInstruction[];
    const blockIndex = site.blockIndex ?? gs.blockIndex;
    const list = current.blocks[blockIndex]!.instructions;

    // 辅助：拆分 load-local2 接收者。
    const splitReceiver = (rli: number): IRInstruction[] => {
      const loadIns = list[rli];
      if (loadIns && loadIns.op === "load-local2") {
        const keepBinding =
          loadIns.first === receiverBinding ? loadIns.second : loadIns.first;
        return [
          ...list.slice(0, rli),
          { op: "load-local", binding: keepBinding },
        ];
      }
      return list.slice(0, rli);
    };

    if (chosen.kind === "method") {
      if (bodyResultEffect === undefined) {
        changed = false;
        break;
      }
      const argIns = list.slice(gs.argStart, gs.callIndex);
      const paramStores: IRInstruction[] = [];
      for (let k = methodIr.params.length - 1; k >= 0; k--) {
        paramStores.push({ op: "store-local", binding: paramTemps[k]! });
      }
      const loadIns = list[gs.receiverLoadIndex];
      let prefix: IRInstruction[];
      if (loadIns && loadIns.op === "load-local2") {
        const keepBinding =
          loadIns.first === receiverBinding ? loadIns.second : loadIns.first;
        prefix = [
          ...list.slice(0, gs.receiverLoadIndex),
          { op: "load-local", binding: keepBinding },
        ];
      } else {
        prefix = list.slice(0, gs.receiverLoadIndex);
      }
      const suffix = list.slice(gs.callIndex + 1);
      newInstructions = [
        ...prefix,
        ...argIns,
        ...paramStores,
        ...finalBodyIns,
        ...resultIns,
        ...suffix,
      ];
    } else if (chosen.kind === "getter") {
      if (bodyResultEffect === undefined) {
        changed = false;
        break;
      }
      const v = gs.variant;
      if (v === "gp-local-const") {
        const i = gs.index!;
        newInstructions = [
          ...list.slice(0, i),
          ...finalBodyIns,
          ...resultIns,
          ...list.slice(i + 1),
        ];
      } else if (v === "gp-local-const-store") {
        const i = gs.index!;
        newInstructions = [
          ...list.slice(0, i),
          ...finalBodyIns,
          ...resultIns,
          { op: "store-local", binding: gs.targetBinding! },
          ...list.slice(i + 1),
        ];
      } else if (v === "gp-const-local") {
        const i = gs.index!;
        const rli = gs.receiverLoadIndex!;
        const prefix = splitReceiver(rli);
        newInstructions = [
          ...prefix,
          ...finalBodyIns,
          ...resultIns,
          { op: "store-local", binding: gs.targetBinding! },
          ...list.slice(i + 1),
        ];
      } else if (v === "gp-const") {
        const i = gs.index!;
        const rli = gs.receiverLoadIndex!;
        const prefix = splitReceiver(rli);
        newInstructions = [
          ...prefix,
          ...finalBodyIns,
          ...resultIns,
          ...list.slice(i + 1),
        ];
      } else if (v === "gp-stack") {
        const i = gs.index!;
        const rli = gs.receiverLoadIndex!;
        // 要求 load/push-const/get-property 连续。
        if (i - rli !== 2) {
          // 不满足形状，跳过本轮。
          changed = false;
          // 退出本轮循环
          break;
        }
        const prefix = splitReceiver(rli);
        newInstructions = [
          ...prefix,
          ...finalBodyIns,
          ...resultIns,
          ...list.slice(i + 1),
        ];
      } else {
        changed = false;
        break;
      }
    } else {
      // setter
      const v = gs.variant;
      if (v === "sp-local-const") {
        // 将 setter 的值参数映射到已有值绑定。
        if (methodIr.params.length > 0 && gs.valueBinding !== undefined) {
          bindingMap.set(methodIr.params[0]!, gs.valueBinding);
        }
        const finalBody2: IRInstruction[] = rewriteBodyIns();
        const popIns = setterPop(finalBody2);
        if (!popIns) {
          changed = false;
          break;
        }
        const i = gs.index!;
        newInstructions = [
          ...list.slice(0, i),
          ...finalBody2,
          ...popIns,
          ...list.slice(i + 1),
        ];
      } else if (v === "sp-const-local") {
        const valueTemp = allocateTemp();
        if (methodIr.params.length > 0)
          bindingMap.set(methodIr.params[0]!, valueTemp);
        const finalBody2: IRInstruction[] = rewriteBodyIns();
        const popIns = setterPop(finalBody2);
        if (!popIns) {
          changed = false;
          break;
        }
        const i = gs.index!;
        newInstructions = [
          ...list.slice(0, i),
          { op: "push-const", value: gs.valueConst },
          { op: "store-local", binding: valueTemp },
          ...finalBody2,
          ...popIns,
          ...list.slice(i + 1),
        ];
      } else if (v === "sp-stack") {
        if (methodIr.params.length > 0 && gs.valueBinding !== undefined) {
          bindingMap.set(methodIr.params[0]!, gs.valueBinding);
        }
        const finalBody2: IRInstruction[] = rewriteBodyIns();
        const popIns = setterPop(finalBody2);
        if (!popIns) {
          changed = false;
          break;
        }
        const i = gs.index!;
        const rli = gs.receiverLoadIndex!;
        if (i - rli !== 3) {
          changed = false;
          break;
        }
        const prefix = splitReceiver(rli);
        newInstructions = [
          ...prefix,
          ...finalBody2,
          ...popIns,
          ...list.slice(i + 1),
        ];
      } else {
        changed = false;
        break;
      }
    }

    const newBlocks: BasicBlock[] = current.blocks.map((b, idx) => {
      if (idx !== blockIndex) return b;
      return { ...b, instructions: newInstructions };
    });

    current = {
      ...current,
      locals: [...current.locals, ...allocated],
      blocks: newBlocks,
    };
    changed = true;
  }

  return current;
}
