import type { CommentNode, FunctionLikeNode } from "../parser/ast-types.js";

export type DirectiveKind = "virtualize" | "native";

const DIRECTIVE_PATTERN = /@(virtualize|native)\b/;

/** Guard against attaching a far-away comment to a function. */
const MAX_GAP = 256;

/**
 * Resolve the {@link DirectiveKind} declared by the comment that immediately
 * precedes a function, if any.
 *
 * A comment is attached only when the text between the end of the comment and
 * the start of the function is entirely whitespace (and within {@link MAX_GAP}
 * characters). This mirrors how authors write `/* @virtualize *\/` directly
 * above a function declaration and prevents a comment from "leaking" onto a
 * later function that is separated by real code.
 */
export function resolveDirective(
  fn: FunctionLikeNode,
  comments: readonly CommentNode[],
  source: string,
): DirectiveKind | null {
  const leading = findLeadingComment(fn, comments, source);
  if (!leading) return null;

  const match = DIRECTIVE_PATTERN.exec(leading.value);
  if (!match) return null;

  const kind = match[1];
  return kind === "virtualize" || kind === "native" ? kind : null;
}

function findLeadingComment(
  fn: FunctionLikeNode,
  comments: readonly CommentNode[],
  source: string,
): CommentNode | null {
  let best: CommentNode | null = null;

  for (const comment of comments) {
    if (comment.end > fn.start) continue;
    if (fn.start - comment.end > MAX_GAP) continue;
    // Only whitespace may separate the comment from the function.
    if (source.slice(comment.end, fn.start).trim() !== "") continue;
    if (!best || comment.end > best.end) best = comment;
  }

  return best;
}
