/**
 * Project-internal AST types.
 *
 * These are intentionally minimal, parser-agnostic shapes. Concrete parsers
 * (e.g. Acorn) are adapted into these interfaces by a {@link ParserAdapter}
 * so that compiler layers never depend on parser-specific node definitions.
 */

export type SourceType = "script" | "module";

/** Base shape shared by every AST node the compiler cares about. */
export interface Node {
  readonly type: string;
  /** Inclusive start offset in the original source. */
  readonly start: number;
  /** Exclusive end offset in the original source. */
  readonly end: number;
}

export interface CommentNode {
  readonly type: "Line" | "Block";
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

export interface ProgramNode extends Node {
  readonly type: "Program";
  readonly sourceType: SourceType;
  readonly body: readonly Node[];
}

/** Function-like nodes discoverable by the virtualizer. */
export type FunctionNodeType =
  "FunctionDeclaration" | "FunctionExpression" | "ArrowFunctionExpression";

export interface FunctionLikeNode extends Node {
  readonly type: FunctionNodeType;
  readonly id: Node | null;
  readonly params: readonly Node[];
  readonly body: Node;
  readonly async: boolean;
  readonly generator: boolean;
}

export interface ParseOptions {
  sourceType: SourceType;
  ecmaVersion: "latest" | number;
  allowHashBang?: boolean;
  preserveComments?: boolean;
  /** 是否校验私有字段存在性（Acorn 的 checkPrivateFields）。内联 eval 体中
   *  的私有成员在无类上下文下解析，需关闭此校验，由 Byteveil 自身的
   *  classInfo 解析私有名。 */
  checkPrivateFields?: boolean;
}

export interface ParsedProgram {
  readonly ast: ProgramNode;
  readonly comments: readonly CommentNode[];
  readonly sourceType: SourceType;
}

/** Type guard for the minimal {@link Node} shape. */
export function isNode(value: unknown): value is Node {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.type === "string" &&
    typeof candidate.start === "number" &&
    typeof candidate.end === "number"
  );
}

/** Type guard for function-like nodes. */
export function isFunctionNode(value: unknown): value is FunctionLikeNode {
  if (!isNode(value)) return false;
  const type = value.type;
  return (
    type === "FunctionDeclaration" ||
    type === "FunctionExpression" ||
    type === "ArrowFunctionExpression"
  );
}

/** 读取 AST 节点的任意字段（这些最小类型未声明具体形状）。 */
export function field(node: Node, key: string): unknown {
  return (node as unknown as Record<string, unknown>)[key];
}

/** 把 unknown 收窄为 Node（仅当具备 type 字段）。 */
export function asNode(value: unknown): Node | undefined {
  if (typeof value === "object" && value !== null && "type" in value) {
    return value as Node;
  }
  return undefined;
}
