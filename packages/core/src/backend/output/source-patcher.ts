/**
 * 源码局部替换器。
 *
 * 保留原始源码文本，只对目标函数节点做局部替换，避免整文件 AST 重新打印导致
 * 注释丢失与格式漂移。编辑按起点升序拼接成一次 join，并校验范围合法与不重叠。
 */

export interface SourceEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/**
 * 应用一组不重叠的源码编辑。
 *
 * @throws 当编辑范围非法（越界 / 反向）或彼此重叠时抛错。
 */
export function applyEdits(source: string, edits: SourceEdit[]): string {
  if (edits.length === 0) return source;

  // 升序拼接：每段只复制一次，避免降序逐次 slice 造成 O(E×N) 的前缀重复拷贝。
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let cursor = 0; // 已写入到的源码位置

  for (const edit of sorted) {
    if (edit.start < 0 || edit.end < edit.start || edit.end > source.length) {
      throw new Error(
        `非法的编辑范围: [${edit.start}, ${edit.end}) (源码长度 ${source.length})`,
      );
    }
    // 升序时当前编辑起点落在上一段区间内即为重叠，错误文案保持原样。
    if (edit.start < cursor) {
      throw new Error(
        `overlapping edit ranges: [${edit.start}, ${edit.end}) 与后续编辑冲突`,
      );
    }
    parts.push(source.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  parts.push(source.slice(cursor));

  return parts.join("");
}
