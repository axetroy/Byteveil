/**
 * 展示层折叠产物里内嵌的运行时。
 *
 * 为什么要折叠：`runtime: { mode: "inline" }` 时运行时被压缩成一整行塞在产物头部（约 87 KB）。
 * 让 Monaco 渲染它既慢，又把真正想看的业务代码挤出屏幕；而这段文本是 VM 解释器与
 * 解码器——机器代码，读者永远不需要逐行读它。
 *
 * 折叠只改**显示**：复制 / 下载取的仍是 `output` 原文。占位代码刻意与原文同形
 * （IIFE 返回 `createRuntime`），并且调用时直接抛错——有人把折叠片段单独复制出去
 * 试跑，得到的是「这是展示层折叠」的解释，而不是莫名的 `Cannot read properties`。
 *
 * 边界定位交给 `inlineRuntimeRange()`（`byteveil` 导出）：产者（`obfuscate()`）与
 * 展示层共用同一份形状常量，压缩后只剩那两处固定换行可锚定。
 */
import { inlineRuntimeRange } from "byteveil";
import { formatBytes } from "./format-bytes";

export interface FoldText {
  /** 说明性注释，`{size}` 会被替换为易读体积。 */
  note: string;
  /** 折叠提示，同时作为占位实现抛出的错误信息。 */
  hint: string;
}

/**
 * 把产物里的内嵌运行时段换成一段占位代码。
 *
 * 未内嵌运行时时原样返回（调用方可据此判断是否需要显示折叠开关：
 * `folded !== code`）。
 */
export function foldInlineRuntime(code: string, text: FoldText): string {
  const range = inlineRuntimeRange(code);
  if (!range) return code;
  const size = formatBytes(
    new TextEncoder().encode(code.slice(range.start, range.end)).length,
  );
  const note = text.note.replace("{size}", size);
  const folded =
    `var __bv_createRuntime = (function () {\n` +
    `  // ${note}\n` +
    `  // ${text.hint}\n` +
    `  return function createRuntime() {\n` +
    `    throw new Error(${JSON.stringify(text.hint)});\n` +
    `  };\n` +
    `})();`;
  return `${code.slice(0, range.start)}${folded}${code.slice(range.end)}`;
}
