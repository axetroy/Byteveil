import type { CommentNode, FunctionLikeNode } from "../parser/ast-types.js";

export type DirectiveKind = "virtualize" | "native";

// 后面不能紧跟 `-` 或单词字符：`@virtualize-file` 是文件级标注，
// 不能被当成函数上的 `@virtualize` 标注。
const DIRECTIVE_PATTERN = /@(virtualize|native)(?![\w-])/;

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
    // Only whitespace (or a transparent `export` modifier) may separate the
    // comment from the function.
    if (!isTransparentGap(source.slice(comment.end, fn.start))) continue;
    if (!best || comment.end > best.end) best = comment;
  }

  return best;
}

/**
 * `export function …` 的 AST 起点在 `function` 关键字上，注释与函数之间会多出
 * `export`（或 `export default`）。这类修饰符不影响注释归属，视为透明间隙。
 */
function isTransparentGap(gap: string): boolean {
  const trimmed = gap.trim();
  return trimmed === "" || trimmed === "export" || trimmed === "export default";
}
