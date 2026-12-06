/**
 * 输出打包器：把运行时、字节码与打过补丁的源码拼成自包含的 .js 文件。
 *
 * 支持两种首发格式：
 * - "iife"：整体包裹在立即执行函数中，适合直接 <script> 加载。
 * - "module"：在模块作用域前置运行时，保留源码原有的 import/export。
 */

import { generateRuntime } from "../runtime/generator.js";
import type { OpcodeMap } from "../bytecode/opcode-map.js";

export type OutputFormat = "iife" | "module";

/** 把字节数组编码为 base64（分块避免大数组展开溢出）。 */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 生成“运行时 + 实例”源码（可注入全局对象初始化、物理映射与裁剪集合）。 */
export function buildRuntime(
  bytecode: Uint8Array | string,
  globalsInit = "",
  map?: OpcodeMap,
  usedOpcodes?: Set<number>,
): string {
  return generateRuntime(bytecode, globalsInit, map, usedOpcodes);
}

/** 拆分可选的 hashbang（#!...）与正文。 */
function splitShebang(source: string): { shebang: string; body: string } {
  if (source.startsWith("#!")) {
    const newline = source.indexOf("\n");
    if (newline === -1) return { shebang: source, body: "" };
    return {
      shebang: source.slice(0, newline),
      body: source.slice(newline + 1),
    };
  }
  return { shebang: "", body: source };
}

/** 拼装最终输出。 */
export function assembleOutput(
  runtimeSource: string,
  patchedSource: string,
  format: OutputFormat,
): string {
  const { shebang, body } = splitShebang(patchedSource);
  const prefix = shebang ? `${shebang}\n` : "";

  if (format === "module") {
    return `${prefix}${runtimeSource}\n${body}`;
  }

  return `${prefix}(function () {\n${runtimeSource}\n${body}\n})();\n`;
}
