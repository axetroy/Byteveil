/**
 * 类构造器 → 方法函数映射表（方法分派虚调用消除的基础设施）。
 *
 * 本阶段仅提供表的构建能力，不改变运行时行为。后续优化可依据此表把
 * `obj.method(...)` 在编译期解析为所属类的方法函数，再结合接收者类型
 * 证明进行内联。
 *
 * 键：类的构造器函数 id（`FunctionIR.owningClassConstructorId` 的来源，
 * 即 `ClassInfo.ctor`）。值：方法名 → 方法函数 id 的映射。
 */

import type { BindingId } from "../analysis/binding.js";
import type { FunctionIR, IRInstruction } from "./nodes.js";
import { stackPopsPushes } from "./stack-flow.js";

export type ClassMethodTable = Map<number, Map<string, number>>;

/**
 * 从一组函数 IR 构建「构造器函数 id → (方法名 → 方法函数 id)」映射表。
 *
 * 只收录 `isClassMethod === true` 且拥有 `owningClassConstructorId` 与
 * 非空 `name` 的函数。继承场景下，子类方法与父类方法分别挂在各自的
 * 构造器键下；调用方需沿继承链查找。
 */
export function buildClassMethodTable(
  irs: readonly FunctionIR[],
): ClassMethodTable {
  const table: ClassMethodTable = new Map();
  for (const ir of irs) {
    if (ir.isClassMethod !== true) continue;
    if (ir.owningClassConstructorId === undefined) continue;
    if (typeof ir.name !== "string" || ir.name === "") continue;
    const ctorId = ir.owningClassConstructorId;
    let methods = table.get(ctorId);
    if (methods === undefined) {
      methods = new Map();
      table.set(ctorId, methods);
    }
    // 同名方法：后声明覆盖先声明（与类定义语义一致）。
    methods.set(ir.name, ir.id);
  }
  return table;
}

/**
 * 沿继承链查找方法函数 id：由调用方提供父类构造器 id 的解析函数。
 *
 * `resolveSuperCtor` 返回给定构造器 id 的父类构造器 id（或 undefined）。
 * 本函数不自行判定继承关系，仅按表与解析函数遍历。
 */
export function lookupClassMethod(
  table: ClassMethodTable,
  ctorId: number,
  methodName: string,
  resolveSuperCtor?: (ctorId: number) => number | undefined,
): number | undefined {
  let current: number | undefined = ctorId;
  const seen = new Set<number>();
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const methods = table.get(current);
    if (methods !== undefined) {
      const fnId = methods.get(methodName);
      if (fnId !== undefined) return fnId;
    }
    current = resolveSuperCtor ? resolveSuperCtor(current) : undefined;
  }
  return undefined;
}

export interface ClassBindingScan {
  /** 持有某个类句柄的绑定（含类声明绑定、内部临时槽与单次拷贝副本）→ 构造器 id。 */
  readonly bindingToCtor: Map<BindingId, number>;
  /** 构造器 id → 其类句柄绑定集合。 */
  readonly ctorBindings: Map<number, Set<BindingId>>;
  /** 构造器 id → 定义该类的函数。 */
  readonly ctorDefiningFn: Map<number, FunctionIR>;
  /** 构造器 id → 是否为派生类（`make-derived-class`）。 */
  readonly ctorDerived: Map<number, boolean>;
}

interface ClassScanToken {
  readonly cls?: number;
}

const scanCache = new WeakMap<readonly FunctionIR[], ClassBindingScan>();

/**
 * 通过栈模拟追踪 `make-class` / `make-derived-class` 产生的类句柄流向：
 * 不依赖固定指令序列，类表达式、分支与临时槽拷贝都能正确归属到构造器。
 */
export function scanClassBindings(
  irs: readonly FunctionIR[],
): ClassBindingScan {
  const cached = scanCache.get(irs);
  if (cached !== undefined) return cached;
  let hasClassDef = false;
  for (const f of irs) {
    for (const block of f.blocks) {
      for (const ins of block.instructions) {
        if (ins.op === "make-class" || ins.op === "make-derived-class") {
          hasClassDef = true;
          break;
        }
      }
      if (hasClassDef) break;
    }
    if (hasClassDef) break;
  }
  if (!hasClassDef) {
    const empty: ClassBindingScan = {
      bindingToCtor: new Map(),
      ctorBindings: new Map(),
      ctorDefiningFn: new Map(),
      ctorDerived: new Map(),
    };
    scanCache.set(irs, empty);
    return empty;
  }
  const bindingToCtor = new Map<BindingId, number>();
  const ctorBindings = new Map<number, Set<BindingId>>();
  const ctorDefiningFn = new Map<number, FunctionIR>();
  const ctorDerived = new Map<number, boolean>();

  const record = (
    ctor: number,
    binding: BindingId,
    fn: FunctionIR,
    derived: boolean,
  ): void => {
    const prev = bindingToCtor.get(binding);
    if (prev !== undefined && prev !== ctor) {
      // 同一绑定被两个不同类写入：保留为空，调用方会因缺少映射而回退。
      bindingToCtor.delete(binding);
    } else {
      bindingToCtor.set(binding, ctor);
    }
    let set = ctorBindings.get(ctor);
    if (!set) {
      set = new Set();
      ctorBindings.set(ctor, set);
    }
    set.add(binding);
    if (!ctorDefiningFn.has(ctor)) ctorDefiningFn.set(ctor, fn);
    if (derived) ctorDerived.set(ctor, true);
  };

  for (const f of irs) {
    for (const block of f.blocks) {
      const stack: ClassScanToken[] = [];
      const pop = (): ClassScanToken => stack.pop() ?? {};
      const push = (t: ClassScanToken): void => {
        stack.push(t);
      };
      for (const ins of block.instructions) {
        switch (ins.op) {
          case "make-class": {
            pop();
            const ctor = ins.ctor;
            if (!ctorDefiningFn.has(ctor)) ctorDefiningFn.set(ctor, f);
            if (!ctorBindings.has(ctor)) ctorBindings.set(ctor, new Set());
            push({ cls: ctor });
            continue;
          }
          case "make-derived-class": {
            pop();
            pop();
            const ctor = ins.ctor;
            ctorDefiningFn.set(ctor, ctorDefiningFn.get(ctor) ?? f);
            ctorDerived.set(ctor, true);
            if (!ctorBindings.has(ctor)) ctorBindings.set(ctor, new Set());
            push({ cls: ctor });
            continue;
          }
          case "load-local": {
            const cls = bindingToCtor.get(ins.binding);
            push(cls !== undefined ? { cls } : {});
            continue;
          }
          case "load-local2": {
            const a = bindingToCtor.get(ins.first);
            const b = bindingToCtor.get(ins.second);
            push(a !== undefined ? { cls: a } : {});
            push(b !== undefined ? { cls: b } : {});
            continue;
          }
          case "load-up": {
            const cls = bindingToCtor.get(ins.binding);
            push(cls !== undefined ? { cls } : {});
            continue;
          }
          case "dup": {
            const top = stack.length > 0 ? stack[stack.length - 1]! : {};
            push(top);
            continue;
          }
          case "store-local":
          case "init-binding": {
            const t = pop();
            if (t.cls !== undefined) record(t.cls, ins.binding, f, false);
            continue;
          }
          case "init-local-binding":
          case "copy-local": {
            const cls = bindingToCtor.get(ins.source);
            if (cls !== undefined) record(cls, ins.target, f, false);
            continue;
          }
          case "store-const-local":
          case "init-const-binding":
          case "init-undefined-binding":
          case "get-property-local-const-store":
          case "set-property-local":
          case "set-property-local-const":
          case "set-property-const-local":
          case "prop-accum-local":
          case "prop-accum-const-local":
          case "mark-tdz":
          case "mark-const":
          case "refresh-binding":
          case "prologue-end":
          case "cmp-local-const":
          case "cmp-branch":
          case "cmp-local-prop-const":
          case "cmp-local-prop-chain-const":
          case "inc-cmp-local":
          case "inc-cmp-local-prop-const":
          case "inc-cmp-local-prop-chain-const":
          case "set-function-name":
            // 这些指令不改写栈顶的类句柄（或完全不碰操作数栈）。
            continue;
          case "set-function-name-key":
            // 弹出栈顶函数句柄并压回（仍是同一值语义，但通常不是类句柄）。
            pop();
            push({});
            continue;
          default:
            break;
        }
        const flow = stackPopsPushes(ins as IRInstruction);
        if (flow.pops > 0) {
          if (stack.length >= flow.pops) stack.length -= flow.pops;
          else stack.length = 0;
        }
        for (let k = 0; k < flow.pushes; k++) push({});
      }
    }
  }
  const result = { bindingToCtor, ctorBindings, ctorDefiningFn, ctorDerived };
  scanCache.set(irs, result);
  return result;
}
