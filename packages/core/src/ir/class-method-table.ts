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

import type { FunctionIR } from "./nodes.js";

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
