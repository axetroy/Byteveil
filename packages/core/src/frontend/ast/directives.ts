import type { CommentNode, FunctionLikeNode } from "../parser/ast-types.js";

export type DirectiveKind = "virtualize" | "native";

// 后面不能紧跟 `-` 或单词字符：`@virtualize-file` 是文件级标注，
// 不能被当成函数上的 `@virtualize` 标注。
const DIRECTIVE_PATTERN = /@(virtualize|native)(?![\w-])/;

/** Guard against attaching a far-away comment to a function. */
const MAX_GAP = 256;

/**
 * Resolve the {@link DirectiveKind} declared by the leading comment group
 * immediately preceding a function, if any.
 *
 * Adjacent comments—such as `// @virtualize` above a JSDoc block, or a JSDoc
 * block above `// @virtualize`—form one leading group as long as every gap
 * between them and the function contains only whitespace (plus a leading
 * `export` modifier) and the whole group stays within {@link MAX_GAP}. When
 * multiple comments carry a directive, the one closest to the function wins.
 * This lets authors combine `@virtualize` with JSDoc in either order without
 * letting a directive leak across intervening code.
 */
export function resolveDirective(
  fn: FunctionLikeNode,
  comments: readonly CommentNode[],
  source: string,
): DirectiveKind | null {
  // Acorn 按源码顺序收集注释，end 单调递增。二分定位后向前回扫，
  // 只需检查函数前紧邻的少数候选。
  let lo = 0;
  let hi = comments.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (comments[mid]!.end <= fn.start) lo = mid + 1;
    else hi = mid;
  }

  let limit = fn.start;
  let adjacentToFn = true;
  for (let i = lo - 1; i >= 0; i--) {
    const comment = comments[i]!;
    if (fn.start - comment.end > MAX_GAP) break;
    const gap = source.slice(comment.end, limit);
    // 与函数之间允许 `export` 修饰符；注释之间只允许空白，跨越真实代码即断开。
    if (!(adjacentToFn ? isTransparentGap(gap) : isWhitespace(gap))) break;

    const match = DIRECTIVE_PATTERN.exec(comment.value);
    if (match) {
      const kind = match[1];
      return kind === "virtualize" || kind === "native" ? kind : null;
    }
    limit = comment.start;
    adjacentToFn = false;
  }

  return null;
}

function isWhitespace(gap: string): boolean {
  return gap.trim() === "";
}

/**
 * `export function …` 的 AST 起点在 `function` 关键字上，注释与函数之间会多出
 * `export`（或 `export default`）。这类修饰符不影响注释归属，视为透明间隙。
 */
function isTransparentGap(gap: string): boolean {
  const trimmed = gap.trim();
  return trimmed === "" || trimmed === "export" || trimmed === "export default";
}
