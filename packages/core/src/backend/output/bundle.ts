/**
 * 输出打包器：把字节码与打过补丁的源码拼成模块 / IIFE 产物。
 *
 * 运行时不内嵌：产物引用 `createRuntime`（由使用方 `import`，或用插件自动插入）。
 *
 * 支持两种格式：
 * - "iife"：整体包裹在立即执行函数中，适合直接 <script> 加载。
 * - "module"：在模块作用域前置运行时代码，保留源码原有的 import/export。
 */

import { encodeBase64 } from "../bytecode/base64.js";

export type OutputFormat = "iife" | "module";

/** 把字节数组编码为 base64 字符串字面量；运行时 createRuntime 直接接受。 */
export function toBytecodeLiteral(bytes: Uint8Array): string {
  return JSON.stringify(encodeBase64(bytes));
}

/** 把字节数组编码为 `new Uint8Array([...])` 字面量（分块避免超大行）。 */
export function toUint8ArrayLiteral(bytes: Uint8Array): string {
  const chunk = 0x1000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(bytes.subarray(i, i + chunk).join(","));
  }
  return `new Uint8Array([${parts.join(",")}])`;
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
