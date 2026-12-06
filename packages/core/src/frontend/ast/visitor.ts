import { isFunctionNode, isNode } from "../parser/ast-types.js";
import type { FunctionLikeNode, Node } from "../parser/ast-types.js";

export type VisitCallback = (node: Node, parent: Node | null) => void;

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

  for (const key of Object.keys(root)) {
    if (SKIP_KEYS.has(key)) continue;
    const value = (root as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) walk(item, visit, root);
      }
    } else if (isNode(value)) {
      walk(value, visit, root);
    }
  }
}

const SKIP_KEYS = new Set(["type", "start", "end", "range", "loc", "raw"]);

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
