/**
 * IR builder 用到的纯函数：不持有 builder 状态，也不发射指令。
 */

import type { BinaryOperator } from "../nodes.js";
import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
} from "../../frontend/parser/ast-types.js";
import { walk } from "../../frontend/ast/visitor.js";

/**
 * 子表达式是否被括号包裹。
 *
 * 括号不产生 AST 节点，只能靠源偏移差判断：`(fn) = f` 的 AssignmentExpression
 * 起点是 `(`，而 left 的起点是 `fn`。规范里括号包裹的 LeftHandSideExpression
 * 不是 IdentifierReference，因此不做命名推断（`(fn) = function(){}` 的名字为 ""）。
 */
export function isParenthesized(child: Node, parent: Node): boolean {
  return child.start > parent.start;
}

/** 匿名函数 / 箭头函数 / 类表达式才会获得 NameInference 推导的名字。 */
export function isAnonymousFunctionLike(node: Node | undefined): boolean {
  if (!node) return false;
  if (
    node.type !== "FunctionExpression" &&
    node.type !== "ArrowFunctionExpression" &&
    node.type !== "ClassExpression"
  ) {
    return false;
  }
  const id = field(node, "id");
  return id === undefined || id === null;
}

/**
 * 检查函数（含参数默认值）是否可能用到 super。
 *
 * 用于判断对象字面量的方法 / 访问器是否需要 home 对象：`m(x = super.y) {}`
 * 的 super 在参数初始化时就会求值，漏掉参数会导致 home 缺失。
 */
export function functionContainsSuper(node: FunctionLikeNode): boolean {
  let hasSuper = false;
  const check = (root: Node | undefined): void => {
    if (!root) return;
    walk(root, (n) => {
      if (n.type === "Super") hasSuper = true;
    });
  };
  const params = field(node, "params");
  if (Array.isArray(params)) {
    for (const param of params) check(asNode(param));
  }
  check(node.body);
  return hasSuper;
}

/** 去掉 ChainExpression 外壳，返回内部表达式（括号不破坏引用语义）。 */
export function unwrapChain(node: Node): Node {
  return node.type === "ChainExpression"
    ? (field(node, "expression") as Node)
    : node;
}

/** 复合赋值运算符 → 基础二元运算符（`+=` → `+`）。 */
export function compoundToBinary(operator: string): BinaryOperator {
  switch (operator) {
    case "+=":
      return "+";
    case "-=":
      return "-";
    case "*=":
      return "*";
    case "/=":
      return "/";
    case "%=":
      return "%";
    case "**=":
      return "**";
    case "&=":
      return "&";
    case "|=":
      return "|";
    case "^=":
      return "^";
    case "<<=":
      return "<<";
    case ">>=":
      return ">>";
    case ">>>=":
      return ">>>";
    default:
      throw new Error(
        `IR build error: unsupported compound assignment ${operator}`,
      );
  }
}
