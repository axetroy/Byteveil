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
