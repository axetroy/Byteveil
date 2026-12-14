import { isFunctionNode, isNode } from "../parser/ast-types.js";
import type { FunctionLikeNode, Node } from "../parser/ast-types.js";

export type VisitCallback = (node: Node, parent: Node | null) => void;

/** 遍历时跳过的源码位置等非结构字段。 */
const SKIP_KEYS = new Set(["type", "start", "end", "range", "loc", "raw"]);

/**
 * 返回一个节点的直接子节点，跳过源码位置字段。
 *
 * 与 {@link walk} 共用同一份过滤规则：需要自己维护作用域栈的调用方（如产物层
 * 的宿主作用域分析）直接复用这里，不要再抄一份字段名单。
 */
export function childNodes(node: Node): Node[] {
  const out: Node[] = [];
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) out.push(item);
      }
    } else if (isNode(value)) {
      out.push(value);
    }
  }
  return out;
}

/**
 * Parser-agnostic depth-first traversal.
 *
 * Walks any object graph made of {@link Node}-shaped values, descending into
 * child nodes and arrays of nodes while skipping source-position metadata.
 * This deliberately avoids depending on a specific parser's walker so the
 * traversal contract stays stable across parser adapters.
 */
export function walk(
  root: Node,
  visit: VisitCallback,
  parent: Node | null = null,
): void {
  visit(root, parent);
  for (const child of childNodes(root)) walk(child, visit, root);
}

/**
 * Discover every function-like node in the program, in source order.
 */
export function collectFunctions(root: Node): FunctionLikeNode[] {
  const functions: FunctionLikeNode[] = [];
  walk(root, (node) => {
    if (isFunctionNode(node)) functions.push(node);
  });
  functions.sort((a, b) => a.start - b.start);
  return functions;
}
