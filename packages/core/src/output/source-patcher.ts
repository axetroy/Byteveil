/**
 * 源码局部替换器。
 *
 * 保留原始源码文本，只对目标函数节点做局部替换，避免整文件 AST 重新打印导致
 * 注释丢失与格式漂移。所有编辑按起点降序应用，并校验范围合法与不重叠。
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

  // 从后往前替换，避免前面的替换改变后面编辑的偏移。
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let output = source;
  let boundary = source.length; // 上一个（更靠后的）编辑的起点

  for (const edit of sorted) {
    if (edit.start < 0 || edit.end < edit.start || edit.end > source.length) {
      throw new Error(
        `非法的编辑范围: [${edit.start}, ${edit.end}) (源码长度 ${source.length})`,
      );
    }
    // 降序遍历时，当前编辑的 end 必须不超过上一个编辑的 start，否则重叠。
    if (edit.end > boundary) {
      throw new Error(
        `overlapping edit ranges: [${edit.start}, ${edit.end}) 与后续编辑冲突`,
      );
    }
    output =
      output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
    boundary = edit.start;
  }

  return output;
}
