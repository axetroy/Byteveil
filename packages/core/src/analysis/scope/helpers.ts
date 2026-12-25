/**
 * 作用域分析用到的纯函数：合成节点与函数名归一。
 */

import {
  field,
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";

/**
 * 构造合成 AST 节点（无源码偏移，start/end 置 0）。
 * 用于把实例字段初始化注入构造器 / 合成构造器；编译器只读 type 与具名字段，
 * 偏移仅用于诊断与源码映射，故 0 值可安全占位。
 */
export function synNode(type: string, extra: Record<string, unknown>): Node {
  return { type, start: 0, end: 0, ...extra } as unknown as Node;
}

export function functionName(fn: FunctionLikeNode): string {
  const id = fn.id as { name?: unknown } | null;
  // 匿名函数的 name 属性为空串（而非展示用的占位符）。
  return id && typeof id.name === "string" ? id.name : "";
}

/**
 * 表达式求值结果是否必然是一个构造器。
 *
 * 类表达式与普通函数表达式总是创建带 [[Construct]] 的函数；async / generator
 * 函数没有 [[Construct]]，箭头函数根本不是函数表达式，都不算。
 */
export function isStaticConstructorExpression(node: Node): boolean {
  if (node.type === "ClassExpression") return true;
  if (node.type === "FunctionExpression") {
    return field(node, "async") !== true && field(node, "generator") !== true;
  }
  return false;
}
