/**
 * 解析器边界的形状校验。
 *
 * Acorn 的输出经此校验后按对象身份直接当作 {@link CompilerAst} 使用：不重建节点，
 * 因此作用域分析里以节点对象为键的 `Map` 查找全部继续有效。校验只回答一个问题——
 * 「这棵子树里有没有编译器不认识的节点类型」，一旦有，就在**解析器边界**报出
 * 准确区间，而不是等 IR builder 走到那一句才抛 `unsupported expression`。
 */

import type { AstNode, AstNodeType } from "./nodes.js";
import {
  ByteveilError,
  error,
  type Diagnostic,
} from "../../diagnostics/diagnostic.js";

/**
 * 支持范围的真源。
 *
 * 类型标注成 `Record<AstNodeType, true>`：`nodes.ts` 的联合新增成员时这里缺键就会
 * 编译失败，避免「类型有、白名单忘加」导致新语法被误判为不支持。
 */
const AST_NODE_TYPES: { readonly [K in AstNodeType]: true } = {
  // 表达式
  Identifier: true,
  Literal: true,
  ThisExpression: true,
  Super: true,
  ArrayExpression: true,
  ObjectExpression: true,
  FunctionExpression: true,
  ArrowFunctionExpression: true,
  ClassExpression: true,
  UnaryExpression: true,
  UpdateExpression: true,
  BinaryExpression: true,
  LogicalExpression: true,
  AssignmentExpression: true,
  ConditionalExpression: true,
  CallExpression: true,
  NewExpression: true,
  MemberExpression: true,
  ChainExpression: true,
  SequenceExpression: true,
  TemplateLiteral: true,
  TaggedTemplateExpression: true,
  AwaitExpression: true,
  YieldExpression: true,
  MetaProperty: true,
  ImportExpression: true,
  // 模式与属性
  ObjectPattern: true,
  ArrayPattern: true,
  RestElement: true,
  AssignmentPattern: true,
  Property: true,
  SpreadElement: true,
  PrivateIdentifier: true,
  // 语句
  BlockStatement: true,
  EmptyStatement: true,
  DebuggerStatement: true,
  ExpressionStatement: true,
  VariableDeclaration: true,
  FunctionDeclaration: true,
  ClassDeclaration: true,
  ReturnStatement: true,
  ThrowStatement: true,
  TryStatement: true,
  IfStatement: true,
  ForStatement: true,
  ForInStatement: true,
  ForOfStatement: true,
  WhileStatement: true,
  DoWhileStatement: true,
  SwitchStatement: true,
  BreakStatement: true,
  ContinueStatement: true,
  LabeledStatement: true,
  // 类与辅助节点
  ClassBody: true,
  MethodDefinition: true,
  PropertyDefinition: true,
  StaticBlock: true,
  TemplateElement: true,
  VariableDeclarator: true,
  CatchClause: true,
  SwitchCase: true,
};

export const SUPPORTED_NODE_TYPES: ReadonlySet<string> = new Set(
  Object.keys(AST_NODE_TYPES),
);

/** 遍历时不必下探的字段：位置与原始文本对语义无影响。 */
const SKIP_KEYS: ReadonlySet<string> = new Set([
  "type",
  "start",
  "end",
  "range",
  "loc",
  "raw",
  // Literal.regex 是 {pattern, flags}，TemplateElement.value 是 {raw, cooked}，
  // 二者都不是节点，但字面上带 type 检查会更稳妥，显式列在此处跳过。
  "regex",
]);

export interface UnsupportedNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

function isNodeShaped(value: unknown): value is AstNode {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.type === "string" &&
    typeof candidate.start === "number" &&
    typeof candidate.end === "number"
  );
}

/**
 * 深度优先找出子树里第一个不受支持的节点（源码顺序上最靠前的那个）。
 *
 * 只报第一个：编译会在这一处失败，后面的同类问题对用户没有增量信息。
 */
export function findUnsupportedNode(
  root: AstNode,
): UnsupportedNode | undefined {
  let found: UnsupportedNode | undefined;

  const visit = (node: AstNode): void => {
    if (found) return;
    if (!SUPPORTED_NODE_TYPES.has(node.type)) {
      found = { type: node.type, start: node.start, end: node.end };
      return;
    }
    for (const key of Object.keys(node)) {
      if (found) return;
      if (SKIP_KEYS.has(key)) continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (found) return;
          if (isNodeShaped(item)) visit(item);
        }
      } else if (isNodeShaped(value)) {
        visit(value);
      }
    }
  };

  visit(root);
  return found;
}

/** 把「不支持的语法」转成带源码区间的诊断。 */
export function unsupportedSyntaxDiagnostic(node: UnsupportedNode): Diagnostic {
  return error(
    "BYV105",
    `unsupported syntax "${node.type}": this node type has no bytecode lowering`,
    { start: node.start, end: node.end },
  );
}

/**
 * 校验目标函数（含其嵌套闭包）不含编译器不支持的节点类型。
 *
 * @throws {ByteveilError} 携带一条 `BYV105` 诊断，区间指向第一个不受支持的节点
 */
export function assertSupportedAst(root: AstNode): void {
  const unsupported = findUnsupportedNode(root);
  if (!unsupported) return;
  const diagnostic = unsupportedSyntaxDiagnostic(unsupported);
  throw new ByteveilError(diagnostic.message, [diagnostic]);
}
