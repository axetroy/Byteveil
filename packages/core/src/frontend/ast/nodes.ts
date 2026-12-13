/**
 * 编译器自有 AST（CompilerAst）。
 *
 * `parser/ast-types.ts` 只保证「有一个 type/start/end」，字段一律 `unknown`，
 * 于是下游只能 `field(node, "x") as Node` 这样硬取，写错字段名不会报错、漏处理
 * 节点类型也不会报错。这里把编译器**实际支持**的节点收窄成判别联合，目的是：
 *
 * 1. 判别联合让 `switch (node.type)` 之后拿到真类型收窄，字段名由编译器检查；
 * 2. 分派函数的 `default` 分支退化为 `never`，新增语法时先在编译期报错，
 *    而不是运行时抛 `unsupported expression`；
 * 3. 支持范围有了唯一真源：`SUPPORTED_NODE_TYPES` 由本文件穷尽推导（见 check.ts），
 *    解析器边界据此校验，不必等到 IR builder 才暴露不支持。
 *
 * 约定：
 * - 字段名与 ESTree 完全一致，避免转换时产生第二套命名；
 * - `type` 一律是字面量，任何一处写成 `string` 都会让整个联合塌陷；
 * - 这些类型**不重建节点**：Acorn 的输出经 check.ts 校验后按对象身份直接使用，
 *   否则以节点对象为键的 `Map` / `WeakMap`（作用域分析依赖这一层）会全部失效。
 */

import type {
  CommentNode,
  ParsedProgram,
  ParseOptions,
  SourceType,
} from "../parser/ast-types.js";

/** 所有节点的公共部分：源码区间用于诊断定位。 */
export interface AstNode {
  readonly type: string;
  /** 源码起始偏移（含）。 */
  readonly start: number;
  /** 源码结束偏移（不含）。 */
  readonly end: number;
}

// ── 标识符与字面量 ─────────────────────────────────────────────

export interface IdentifierNode extends AstNode {
  readonly type: "Identifier";
  readonly name: string;
}

/** `#x` 形式的私有名，只能出现在成员访问与类成员里。 */
export interface PrivateIdentifierNode extends AstNode {
  readonly type: "PrivateIdentifier";
  readonly name: string;
}

export interface LiteralNode extends AstNode {
  readonly type: "Literal";
  readonly value: unknown;
  readonly raw?: string;
  /** 正则字面量额外带 pattern/flags；`value` 是 RegExp 对象，不可跨 realm 复用。 */
  readonly regex?: { readonly pattern: string; readonly flags: string };
  readonly bigint?: string;
}

// ── 表达式 ───────────────────────────────────────────────────

export interface ThisExpressionNode extends AstNode {
  readonly type: "ThisExpression";
}

/** `super.x` / `super(...)` 的 `super` 本体。 */
export interface SuperNode extends AstNode {
  readonly type: "Super";
}

export interface ArrayExpressionNode extends AstNode {
  readonly type: "ArrayExpression";
  /** 空洞（`[,,]`）以 `null` 占位，不能压缩数组长度。 */
  readonly elements: readonly (ExpressionNode | SpreadElementNode | null)[];
}

export interface ObjectExpressionNode extends AstNode {
  readonly type: "ObjectExpression";
  readonly properties: readonly (PropertyNode | SpreadElementNode)[];
}

/** 对象字面量属性，也用于对象解构模式（此时 `value` 是模式）。 */
export interface PropertyNode extends AstNode {
  readonly type: "Property";
  readonly key: ExpressionNode | PrivateIdentifierNode;
  readonly value: ExpressionNode | PatternNode;
  readonly kind: "init" | "get" | "set";
  readonly method: boolean;
  readonly shorthand: boolean;
  readonly computed: boolean;
}

export interface SpreadElementNode extends AstNode {
  readonly type: "SpreadElement";
  readonly argument: ExpressionNode;
}

export interface FunctionExpressionNode extends AstNode {
  readonly type: "FunctionExpression";
  readonly id: IdentifierNode | null;
  readonly params: readonly PatternNode[];
  readonly body: BlockStatementNode;
  readonly async: boolean;
  readonly generator: boolean;
  readonly expression: boolean;
}

export interface ArrowFunctionExpressionNode extends AstNode {
  readonly type: "ArrowFunctionExpression";
  /** 箭头函数没有自己的名字绑定，恒为 null。 */
  readonly id: null;
  readonly params: readonly PatternNode[];
  /** 表达式体箭头函数直接给出表达式。 */
  readonly body: BlockStatementNode | ExpressionNode;
  readonly async: boolean;
  readonly generator: false;
  readonly expression: boolean;
}

export interface ClassExpressionNode extends AstNode {
  readonly type: "ClassExpression";
  readonly id: IdentifierNode | null;
  readonly superClass: ExpressionNode | null;
  readonly body: ClassBodyNode;
}

export interface UnaryExpressionNode extends AstNode {
  readonly type: "UnaryExpression";
  readonly operator: string;
  readonly prefix: boolean;
  readonly argument: ExpressionNode;
}

export interface UpdateExpressionNode extends AstNode {
  readonly type: "UpdateExpression";
  readonly operator: "++" | "--";
  readonly prefix: boolean;
  readonly argument: ExpressionNode;
}

export interface BinaryExpressionNode extends AstNode {
  readonly type: "BinaryExpression";
  readonly operator: string;
  readonly left: ExpressionNode;
  readonly right: ExpressionNode;
}

export interface LogicalExpressionNode extends AstNode {
  readonly type: "LogicalExpression";
  readonly operator: "&&" | "||" | "??";
  readonly left: ExpressionNode;
  readonly right: ExpressionNode;
}

export interface AssignmentExpressionNode extends AstNode {
  readonly type: "AssignmentExpression";
  readonly operator: string;
  readonly left: ExpressionNode | PatternNode;
  readonly right: ExpressionNode;
  /** 私有字段声明初始化：需先装品牌，与普通赋值的语义不同。 */
  readonly bvPrivInit?: boolean;
  /** 公共字段声明初始化：走 DefineField 而非 [[Set]]。 */
  readonly bvFieldInit?: boolean;
}

export interface ConditionalExpressionNode extends AstNode {
  readonly type: "ConditionalExpression";
  readonly test: ExpressionNode;
  readonly consequent: ExpressionNode;
  readonly alternate: ExpressionNode;
}

export interface CallExpressionNode extends AstNode {
  readonly type: "CallExpression";
  readonly callee: ExpressionNode;
  readonly arguments: readonly (ExpressionNode | SpreadElementNode)[];
  readonly optional: boolean;
}

export interface NewExpressionNode extends AstNode {
  readonly type: "NewExpression";
  readonly callee: ExpressionNode;
  readonly arguments: readonly (ExpressionNode | SpreadElementNode)[];
}

export interface MemberExpressionNode extends AstNode {
  readonly type: "MemberExpression";
  readonly object: ExpressionNode;
  readonly property: ExpressionNode | PrivateIdentifierNode;
  readonly computed: boolean;
  /** 可选链中间环节（`a?.b`）；`ChainExpression` 包裹整条链。 */
  readonly optional: boolean;
}

export interface ChainExpressionNode extends AstNode {
  readonly type: "ChainExpression";
  readonly expression: ExpressionNode;
}

export interface SequenceExpressionNode extends AstNode {
  readonly type: "SequenceExpression";
  readonly expressions: readonly ExpressionNode[];
}

export interface TemplateLiteralNode extends AstNode {
  readonly type: "TemplateLiteral";
  /** `quasis.length === expressions.length + 1`。 */
  readonly quasis: readonly TemplateElementNode[];
  readonly expressions: readonly ExpressionNode[];
}

export interface TemplateElementNode extends AstNode {
  readonly type: "TemplateElement";
  /** 非法转义序列的 `cooked` 为 null（仅 tagged template 允许）。 */
  readonly value: { readonly raw: string; readonly cooked: string | null };
  readonly tail: boolean;
}

export interface TaggedTemplateExpressionNode extends AstNode {
  readonly type: "TaggedTemplateExpression";
  readonly tag: ExpressionNode;
  readonly quasi: TemplateLiteralNode;
}

export interface AwaitExpressionNode extends AstNode {
  readonly type: "AwaitExpression";
  readonly argument: ExpressionNode;
}

export interface YieldExpressionNode extends AstNode {
  readonly type: "YieldExpression";
  readonly argument: ExpressionNode | null;
  /** `yield*`：委托给被迭代对象的迭代器协议。 */
  readonly delegate: boolean;
}

export interface MetaPropertyNode extends AstNode {
  readonly type: "MetaProperty";
  readonly meta: IdentifierNode;
  readonly property: IdentifierNode;
}

export interface ImportExpressionNode extends AstNode {
  readonly type: "ImportExpression";
  readonly source: ExpressionNode;
  readonly options?: ExpressionNode | null;
}

// ── 模式（绑定与赋值目标） ──────────────────────────────────────

export interface ObjectPatternNode extends AstNode {
  readonly type: "ObjectPattern";
  readonly properties: readonly (PropertyNode | RestElementNode)[];
}

export interface ArrayPatternNode extends AstNode {
  readonly type: "ArrayPattern";
  readonly elements: readonly (PatternNode | null)[];
}

export interface RestElementNode extends AstNode {
  readonly type: "RestElement";
  readonly argument: PatternNode;
}

/** 带默认值的模式（`a = 1`），左右次序决定求值顺序。 */
export interface AssignmentPatternNode extends AstNode {
  readonly type: "AssignmentPattern";
  readonly left: PatternNode;
  readonly right: ExpressionNode;
}

// ── 类成员 ───────────────────────────────────────────────────

export interface ClassBodyNode extends AstNode {
  readonly type: "ClassBody";
  readonly body: readonly ClassElementNode[];
}

export interface MethodDefinitionNode extends AstNode {
  readonly type: "MethodDefinition";
  readonly key: ExpressionNode | PrivateIdentifierNode;
  readonly value: FunctionExpressionNode;
  readonly kind: "constructor" | "method" | "get" | "set";
  readonly static: boolean;
  readonly computed: boolean;
}

export interface PropertyDefinitionNode extends AstNode {
  readonly type: "PropertyDefinition";
  readonly key: ExpressionNode | PrivateIdentifierNode;
  /** 无初始化器（`x;`）等价于 `x = undefined`。 */
  readonly value: ExpressionNode | null;
  readonly static: boolean;
  readonly computed: boolean;
}

export interface StaticBlockNode extends AstNode {
  readonly type: "StaticBlock";
  readonly body: readonly StatementNode[];
}

// ── 语句 ─────────────────────────────────────────────────────

export interface BlockStatementNode extends AstNode {
  readonly type: "BlockStatement";
  readonly body: readonly StatementNode[];
}

export interface EmptyStatementNode extends AstNode {
  readonly type: "EmptyStatement";
}

export interface DebuggerStatementNode extends AstNode {
  readonly type: "DebuggerStatement";
}

export interface ExpressionStatementNode extends AstNode {
  readonly type: "ExpressionStatement";
  readonly expression: ExpressionNode;
}

export interface VariableDeclaratorNode extends AstNode {
  readonly type: "VariableDeclarator";
  readonly id: PatternNode;
  readonly init: ExpressionNode | null;
}

export interface VariableDeclarationNode extends AstNode {
  readonly type: "VariableDeclaration";
  readonly kind: "var" | "let" | "const" | "using" | "await using";
  readonly declarations: readonly VariableDeclaratorNode[];
}

export interface FunctionDeclarationNode extends AstNode {
  readonly type: "FunctionDeclaration";
  readonly id: IdentifierNode | null;
  readonly params: readonly PatternNode[];
  readonly body: BlockStatementNode;
  readonly async: boolean;
  readonly generator: boolean;
  readonly expression: boolean;
}

export interface ClassDeclarationNode extends AstNode {
  readonly type: "ClassDeclaration";
  readonly id: IdentifierNode | null;
  readonly superClass: ExpressionNode | null;
  readonly body: ClassBodyNode;
}

export interface ReturnStatementNode extends AstNode {
  readonly type: "ReturnStatement";
  readonly argument: ExpressionNode | null;
}

export interface ThrowStatementNode extends AstNode {
  readonly type: "ThrowStatement";
  readonly argument: ExpressionNode;
}

export interface CatchClauseNode extends AstNode {
  readonly type: "CatchClause";
  /** 可选 catch 绑定（`catch {}`）为 null。 */
  readonly param: PatternNode | null;
  readonly body: BlockStatementNode;
}

export interface TryStatementNode extends AstNode {
  readonly type: "TryStatement";
  readonly block: BlockStatementNode;
  readonly handler: CatchClauseNode | null;
  readonly finalizer: BlockStatementNode | null;
}

export interface IfStatementNode extends AstNode {
  readonly type: "IfStatement";
  readonly test: ExpressionNode;
  readonly consequent: StatementNode;
  readonly alternate: StatementNode | null;
}

export interface ForStatementNode extends AstNode {
  readonly type: "ForStatement";
  readonly init: VariableDeclarationNode | ExpressionNode | null;
  readonly test: ExpressionNode | null;
  readonly update: ExpressionNode | null;
  readonly body: StatementNode;
}

export interface ForInStatementNode extends AstNode {
  readonly type: "ForInStatement";
  readonly left: VariableDeclarationNode | PatternNode;
  readonly right: ExpressionNode;
  readonly body: StatementNode;
}

export interface ForOfStatementNode extends AstNode {
  readonly type: "ForOfStatement";
  readonly left: VariableDeclarationNode | PatternNode;
  readonly right: ExpressionNode;
  /** `for await (... of ...)`。 */
  readonly await: boolean;
  readonly body: StatementNode;
}

export interface WhileStatementNode extends AstNode {
  readonly type: "WhileStatement";
  readonly test: ExpressionNode;
  readonly body: StatementNode;
}

export interface DoWhileStatementNode extends AstNode {
  readonly type: "DoWhileStatement";
  readonly test: ExpressionNode;
  readonly body: StatementNode;
}

export interface SwitchCaseNode extends AstNode {
  readonly type: "SwitchCase";
  /** `default:` 的 test 为 null。 */
  readonly test: ExpressionNode | null;
  readonly consequent: readonly StatementNode[];
}

export interface SwitchStatementNode extends AstNode {
  readonly type: "SwitchStatement";
  readonly discriminant: ExpressionNode;
  readonly cases: readonly SwitchCaseNode[];
}

export interface BreakStatementNode extends AstNode {
  readonly type: "BreakStatement";
  readonly label: IdentifierNode | null;
}

export interface ContinueStatementNode extends AstNode {
  readonly type: "ContinueStatement";
  readonly label: IdentifierNode | null;
}

export interface LabeledStatementNode extends AstNode {
  readonly type: "LabeledStatement";
  readonly label: IdentifierNode;
  readonly body: StatementNode;
}

// ── 联合 ─────────────────────────────────────────────────────

export type ExpressionNode =
  | IdentifierNode
  | LiteralNode
  | ThisExpressionNode
  | SuperNode
  | ArrayExpressionNode
  | ObjectExpressionNode
  | FunctionExpressionNode
  | ArrowFunctionExpressionNode
  | ClassExpressionNode
  | UnaryExpressionNode
  | UpdateExpressionNode
  | BinaryExpressionNode
  | LogicalExpressionNode
  | AssignmentExpressionNode
  | ConditionalExpressionNode
  | CallExpressionNode
  | NewExpressionNode
  | MemberExpressionNode
  | ChainExpressionNode
  | SequenceExpressionNode
  | TemplateLiteralNode
  | TaggedTemplateExpressionNode
  | AwaitExpressionNode
  | YieldExpressionNode
  | MetaPropertyNode
  | ImportExpressionNode;

export type PatternNode =
  | IdentifierNode
  | ObjectPatternNode
  | ArrayPatternNode
  | RestElementNode
  | AssignmentPatternNode;

export type StatementNode =
  | BlockStatementNode
  | EmptyStatementNode
  | DebuggerStatementNode
  | ExpressionStatementNode
  | VariableDeclarationNode
  | FunctionDeclarationNode
  | ClassDeclarationNode
  | ReturnStatementNode
  | ThrowStatementNode
  | TryStatementNode
  | IfStatementNode
  | ForStatementNode
  | ForInStatementNode
  | ForOfStatementNode
  | WhileStatementNode
  | DoWhileStatementNode
  | SwitchStatementNode
  | BreakStatementNode
  | ContinueStatementNode
  | LabeledStatementNode;

export type ClassElementNode =
  MethodDefinitionNode | PropertyDefinitionNode | StaticBlockNode;

export type FunctionNode =
  | FunctionDeclarationNode
  | FunctionExpressionNode
  | ArrowFunctionExpressionNode;

/**
 * 全部节点类型。`AST_NODE_TYPES`（check.ts）以本联合穷尽推导支持集合，
 * 因此新增成员时那份映射会立刻缺少键而编译失败——这正是我们想要的提醒。
 */
export type AstNodeType =
  | ExpressionNode["type"]
  | PatternNode["type"]
  | StatementNode["type"]
  | ClassElementNode["type"]
  | ClassBodyNode["type"]
  | PropertyNode["type"]
  | SpreadElementNode["type"]
  | PrivateIdentifierNode["type"]
  | TemplateElementNode["type"]
  | VariableDeclaratorNode["type"]
  | CatchClauseNode["type"]
  | SwitchCaseNode["type"];

export type AnyAstNode =
  | ExpressionNode
  | PatternNode
  | StatementNode
  | ClassElementNode
  | ClassBodyNode
  | PropertyNode
  | SpreadElementNode
  | PrivateIdentifierNode
  | TemplateElementNode
  | VariableDeclaratorNode
  | CatchClauseNode
  | SwitchCaseNode;

// ── 收窄辅助 ─────────────────────────────────────────────────

/**
 * 把「已知形状但字段宽松」的节点按身份转成 CompilerAst 类型。
 *
 * 只应在校验之后使用：`checkAst` 已确认整棵子树类型受支持，这里的转换不会
 * 篡改对象（同一引用），因此既有的 `Map<Node, …>` 查找全部继续有效。
 */
export function asExpression(node: AstNode): ExpressionNode {
  return node as ExpressionNode;
}

export function asStatement(node: AstNode): StatementNode {
  return node as StatementNode;
}

export function asPattern(node: AstNode): PatternNode {
  return node as PatternNode;
}

export function asFunction(node: AstNode): FunctionNode {
  return node as FunctionNode;
}

/**
 * 穷尽检查的收口点：上面的 `switch` 覆盖了联合全部成员时，`value` 只能是
 * `never`。新增语法若忘了处理，这里会先编译失败。
 */
export function assertNever(value: never, what = "node"): never {
  throw new Error(
    `IR build error: unhandled ${what} ${(value as { type?: string }).type ?? "<unknown>"}`,
  );
}

export type { CommentNode, ParsedProgram, ParseOptions, SourceType };
