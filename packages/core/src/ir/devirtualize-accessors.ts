import type { BindingId } from "../analysis/binding.js";
import { type FunctionIR } from "./nodes.js";
import type { Constant } from "../bytecode/container.js";
import { stackEffect } from "./verifier.js";
import { lookupClassMethod } from "./class-method-table.js";

export interface AccessorSite {
  kind: "getter" | "setter";
  blockIndex: number;
  index: number;
  receiverBinding: BindingId;
  propertyName: string;
  methodIr: FunctionIR;
  variant: string;
  receiverLoadIndex?: number;
  targetBinding?: BindingId;
  valueBinding?: BindingId;
  valueConst?: Constant;
}

export function isInlineableAccessorMethod(ir: FunctionIR): boolean {
  // Reuse the same conservative criteria as method inlining.
  if (ir.async || ir.generator || ir.derived) return false;
  if (ir.hasNestedFunction) return false;
  if (ir.blocks.length !== 1) return false;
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
      ins.op === "load-up" ||
      ins.op === "store-up" ||
      ins.op === "make-closure" ||
      ins.op === "make-class" ||
      ins.op === "make-derived-class" ||
      ins.op === "make-method" ||
      ins.op === "construct"
    )
      return false;
  }
  if (block.instructions.length > 24) return false;
  return true;
}

export function resolveAccessorMethod(
  receiverBinding: BindingId,
  propertyName: string,
  kind: "get" | "set",
  instanceBindingToClassBinding: Map<BindingId, BindingId>,
  classBindingToCtor: Map<BindingId, number>,
  table: Map<number, Map<string, number>>,
  superTable: Map<number, number>,
  byId: Map<number, FunctionIR>,
): FunctionIR | undefined {
  const classBinding = instanceBindingToClassBinding.get(receiverBinding);
  if (classBinding === undefined) return undefined;
  const ctorId = classBindingToCtor.get(classBinding);
  if (ctorId === undefined) return undefined;
  const methodName = `${kind === "get" ? "get" : "set"} ${propertyName}`;
  const methodFnId = lookupClassMethod(table, ctorId, methodName, (id) =>
    superTable.get(id),
  );
  if (methodFnId === undefined) return undefined;
  const methodIr = byId.get(methodFnId);
  if (!methodIr || !isInlineableAccessorMethod(methodIr)) return undefined;
  if (kind === "get" && methodIr.params.length !== 0) return undefined;
  if (kind === "set" && methodIr.params.length !== 1) return undefined;
  return methodIr;
}

export function findGetterSite(
  ir: FunctionIR,
  classBindingToCtor: Map<BindingId, number>,
  instanceBindingToClassBinding: Map<BindingId, BindingId>,
  table: Map<number, Map<string, number>>,
  superTable: Map<number, number>,
  byId: Map<number, FunctionIR>,
): AccessorSite | undefined {
  for (let bi = 0; bi < ir.blocks.length; bi++) {
    const block = ir.blocks[bi]!;
    const list = block.instructions;
    const stack: {
      binding?: BindingId;
      originIndex?: number;
      index: number;
    }[] = [];
    for (let i = 0; i < list.length; i++) {
      const ins = list[i]!;
      if (
        ins.op === "get-property-local-const" &&
        typeof ins.key === "string"
      ) {
        const rb = ins.binding;
        if (instanceBindingToClassBinding.has(rb)) {
          const methodIr = resolveAccessorMethod(
            rb,
            ins.key,
            "get",
            instanceBindingToClassBinding,
            classBindingToCtor,
            table,
            superTable,
            byId,
          );
          if (methodIr)
            return {
              kind: "getter",
              blockIndex: bi,
              index: i,
              receiverBinding: rb,
              propertyName: ins.key,
              methodIr,
              variant: "gp-local-const",
            };
        }
      }
      if (
        ins.op === "get-property-local-const-store" &&
        typeof ins.key === "string"
      ) {
        const rb = ins.source;
        if (instanceBindingToClassBinding.has(rb)) {
          const methodIr = resolveAccessorMethod(
            rb,
            ins.key,
            "get",
            instanceBindingToClassBinding,
            classBindingToCtor,
            table,
            superTable,
            byId,
          );
          if (methodIr)
            return {
              kind: "getter",
              blockIndex: bi,
              index: i,
              receiverBinding: rb,
              propertyName: ins.key,
              methodIr,
              variant: "gp-local-const-store",
              targetBinding: ins.target,
            };
        }
      }
      if (
        ins.op === "get-property-const-local" &&
        typeof ins.key === "string"
      ) {
        if (stack.length > 0) {
          const objSlot = stack[stack.length - 1]!;
          const rb = objSlot.binding;
          if (rb !== undefined && instanceBindingToClassBinding.has(rb)) {
            const methodIr = resolveAccessorMethod(
              rb,
              ins.key,
              "get",
              instanceBindingToClassBinding,
              classBindingToCtor,
              table,
              superTable,
              byId,
            );
            if (methodIr)
              return {
                kind: "getter",
                blockIndex: bi,
                index: i,
                receiverBinding: rb,
                propertyName: ins.key,
                methodIr,
                variant: "gp-const-local",
                receiverLoadIndex: objSlot.originIndex ?? objSlot.index,
                targetBinding: ins.binding,
              };
          }
        }
      }
      if (ins.op === "get-property-const" && typeof ins.key === "string") {
        if (stack.length >= 1) {
          const objSlot = stack[stack.length - 1]!;
          const rb = objSlot.binding;
          if (rb !== undefined && instanceBindingToClassBinding.has(rb)) {
            const methodIr = resolveAccessorMethod(
              rb,
              String(ins.key),
              "get",
              instanceBindingToClassBinding,
              classBindingToCtor,
              table,
              superTable,
              byId,
            );
            if (methodIr)
              return {
                kind: "getter",
                blockIndex: bi,
                index: i,
                receiverBinding: rb,
                propertyName: String(ins.key),
                methodIr,
                variant: "gp-const",
                receiverLoadIndex: objSlot.originIndex ?? objSlot.index,
              };
          }
        }
      }
      if (ins.op === "get-property") {
        if (stack.length >= 2) {
          const objSlot = stack[stack.length - 2]!;
          const keySlot = stack[stack.length - 1]!;
          const keyIns = list[keySlot.index];
          let keyStr: string | undefined;
          if (
            keyIns &&
            keyIns.op === "push-const" &&
            typeof keyIns.value === "string"
          )
            keyStr = keyIns.value;
          const rb = objSlot.binding;
          if (
            keyStr !== undefined &&
            rb !== undefined &&
            instanceBindingToClassBinding.has(rb)
          ) {
            const methodIr = resolveAccessorMethod(
              rb,
              keyStr,
              "get",
              instanceBindingToClassBinding,
              classBindingToCtor,
              table,
              superTable,
              byId,
            );
            if (methodIr)
              return {
                kind: "getter",
                blockIndex: bi,
                index: i,
                receiverBinding: rb,
                propertyName: keyStr,
                methodIr,
                variant: "gp-stack",
                receiverLoadIndex: objSlot.originIndex ?? objSlot.index,
              };
          }
        }
      }

      // stack update
      if (ins.op === "load-local") {
        stack.push({ binding: ins.binding, originIndex: i, index: i });
        continue;
      }
      if (ins.op === "load-local2") {
        stack.push({ binding: ins.first, originIndex: i, index: i });
        stack.push({ binding: ins.second, originIndex: i, index: i });
        continue;
      }
      if (ins.op === "dup") {
        if (stack.length > 0)
          stack.push({ ...stack[stack.length - 1]!, index: i });
        continue;
      }
      if (ins.op === "push-const") {
        stack.push({ binding: undefined, originIndex: i, index: i });
        continue;
      }
      if (ins.op === "get-property-local-const") {
        stack.push({ binding: undefined, originIndex: i, index: i });
        continue;
      }
      if (ins.op === "get-property-local-const-store") {
        continue;
      }
      if (ins.op === "get-property-const-local") {
        stack.length = Math.max(0, stack.length - 1);
        if (stack.length > 0)
          stack[stack.length - 1] = {
            index: i,
            originIndex: stack[stack.length - 1]!.originIndex,
          };
        continue;
      }
      if (ins.op === "get-property" || ins.op === "get-property-const") {
        const need = ins.op === "get-property-const" ? 1 : 2;
        if (stack.length >= need) {
          stack.length -= need;
          stack.push({ binding: undefined, originIndex: i, index: i });
        }
        continue;
      }
      if (
        ins.op === "set-property" ||
        ins.op === "set-property-local" ||
        ins.op === "set-property-local-const" ||
        ins.op === "set-property-const-local"
      ) {
        if (ins.op === "set-property") {
          stack.length = Math.max(0, stack.length - 3);
          if (stack.length > 0)
            stack[stack.length - 1] = {
              index: i,
              originIndex: stack[stack.length - 1]!.originIndex,
            };
        }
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
          stack.push({ binding: undefined, originIndex: i, index: i });
      } else if (effect < 0) {
        stack.length = Math.max(0, stack.length + effect);
        if (!isStore && stack.length > 0)
          stack[stack.length - 1] = {
            index: i,
            originIndex: stack[stack.length - 1]!.originIndex,
          };
      } else {
        if (!isStore && stack.length > 0)
          stack[stack.length - 1] = {
            index: i,
            originIndex: stack[stack.length - 1]!.originIndex,
          };
      }
      if (stack.length > 256) break;
    }
  }
  return undefined;
}

export function findSetterSite(
  ir: FunctionIR,
  classBindingToCtor: Map<BindingId, number>,
  instanceBindingToClassBinding: Map<BindingId, BindingId>,
  table: Map<number, Map<string, number>>,
  superTable: Map<number, number>,
  byId: Map<number, FunctionIR>,
): AccessorSite | undefined {
  for (let bi = 0; bi < ir.blocks.length; bi++) {
    const block = ir.blocks[bi]!;
    const list = block.instructions;
    const stack: {
      binding?: BindingId;
      originIndex?: number;
      index: number;
    }[] = [];
    for (let i = 0; i < list.length; i++) {
      const ins = list[i]!;
      if (
        ins.op === "set-property-local-const" &&
        typeof ins.key === "string"
      ) {
        const rb = ins.obj;
        if (instanceBindingToClassBinding.has(rb)) {
          const methodIr = resolveAccessorMethod(
            rb,
            ins.key,
            "set",
            instanceBindingToClassBinding,
            classBindingToCtor,
            table,
            superTable,
            byId,
          );
          if (methodIr)
            return {
              kind: "setter",
              blockIndex: bi,
              index: i,
              receiverBinding: rb,
              propertyName: ins.key,
              methodIr,
              variant: "sp-local-const",
              valueBinding: ins.value,
            };
        }
      }
      if (
        ins.op === "set-property-const-local" &&
        typeof ins.key === "string"
      ) {
        const rb = ins.obj;
        if (instanceBindingToClassBinding.has(rb)) {
          const methodIr = resolveAccessorMethod(
            rb,
            ins.key,
            "set",
            instanceBindingToClassBinding,
            classBindingToCtor,
            table,
            superTable,
            byId,
          );
          if (methodIr)
            return {
              kind: "setter",
              blockIndex: bi,
              index: i,
              receiverBinding: rb,
              propertyName: ins.key,
              methodIr,
              variant: "sp-const-local",
              valueConst: ins.value,
            };
        }
      }
      if (ins.op === "set-property" && stack.length >= 3) {
        const objSlot = stack[stack.length - 3]!;
        const keySlot = stack[stack.length - 2]!;
        const valueSlot = stack[stack.length - 1]!;
        const keyIns = list[keySlot.index];
        let keyStr: string | undefined;
        if (
          keyIns &&
          keyIns.op === "push-const" &&
          typeof keyIns.value === "string"
        )
          keyStr = keyIns.value;
        const rb = objSlot.binding;
        const vb = valueSlot.binding;
        if (
          keyStr !== undefined &&
          rb !== undefined &&
          instanceBindingToClassBinding.has(rb) &&
          vb !== undefined
        ) {
          const methodIr = resolveAccessorMethod(
            rb,
            keyStr,
            "set",
            instanceBindingToClassBinding,
            classBindingToCtor,
            table,
            superTable,
            byId,
          );
          if (methodIr)
            return {
              kind: "setter",
              blockIndex: bi,
              index: i,
              receiverBinding: rb,
              propertyName: keyStr,
              methodIr,
              variant: "sp-stack",
              receiverLoadIndex: objSlot.originIndex ?? objSlot.index,
              valueBinding: vb,
            };
        }
      }

      // stack update (same as getter)
      if (ins.op === "load-local") {
        stack.push({ binding: ins.binding, originIndex: i, index: i });
        continue;
      }
      if (ins.op === "load-local2") {
        stack.push({ binding: ins.first, originIndex: i, index: i });
        stack.push({ binding: ins.second, originIndex: i, index: i });
        continue;
      }
      if (ins.op === "dup") {
        if (stack.length > 0)
          stack.push({ ...stack[stack.length - 1]!, index: i });
        continue;
      }
      if (ins.op === "push-const") {
        stack.push({ binding: undefined, originIndex: i, index: i });
        continue;
      }
      if (ins.op === "get-property-local-const") {
        stack.push({ binding: undefined, originIndex: i, index: i });
        continue;
      }
      if (ins.op === "get-property-local-const-store") {
        continue;
      }
      if (ins.op === "get-property-const-local") {
        stack.length = Math.max(0, stack.length - 1);
        if (stack.length > 0)
          stack[stack.length - 1] = {
            index: i,
            originIndex: stack[stack.length - 1]!.originIndex,
          };
        continue;
      }
      if (ins.op === "get-property" || ins.op === "get-property-const") {
        const need = ins.op === "get-property-const" ? 1 : 2;
        if (stack.length >= need) {
          stack.length -= need;
          stack.push({ binding: undefined, originIndex: i, index: i });
        }
        continue;
      }
      if (
        ins.op === "set-property" ||
        ins.op === "set-property-local" ||
        ins.op === "set-property-local-const" ||
        ins.op === "set-property-const-local"
      ) {
        if (ins.op === "set-property") {
          stack.length = Math.max(0, stack.length - 3);
          if (stack.length > 0)
            stack[stack.length - 1] = {
              index: i,
              originIndex: stack[stack.length - 1]!.originIndex,
            };
        }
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
          stack.push({ binding: undefined, originIndex: i, index: i });
      } else if (effect < 0) {
        stack.length = Math.max(0, stack.length + effect);
        if (!isStore && stack.length > 0)
          stack[stack.length - 1] = {
            index: i,
            originIndex: stack[stack.length - 1]!.originIndex,
          };
      } else {
        if (!isStore && stack.length > 0)
          stack[stack.length - 1] = {
            index: i,
            originIndex: stack[stack.length - 1]!.originIndex,
          };
      }
      if (stack.length > 256) break;
    }
  }
  return undefined;
}
