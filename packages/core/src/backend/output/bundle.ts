/**
 * 输出打包器：把字节码与打过补丁的源码拼成模块 / IIFE 产物。
 *
 * 运行时不内嵌：产物引用 `createRuntime`（由使用方 `import`，或用插件自动插入）。
 *
 * 支持三种格式：
 * - "iife"：整体包裹在立即执行函数中，适合直接 <script> 加载。
 * - "module"：在模块作用域前置运行时代码，保留源码原有的 import/export。
 * - "commonjs"：普通脚本作用域输出，运行时用 require 引入，import/export 转成 CommonJS。
 */

import { encodeBase64 } from "../../bytecode/base64.js";

export type OutputFormat = "iife" | "module" | "commonjs";

/** 把字节数组编码为 base64 字符串字面量；运行时 createRuntime 直接接受。 */
export function toBytecodeLiteral(bytes: Uint8Array): string {
  return JSON.stringify(encodeBase64(bytes));
}

/**
 * 产物头部标记：生成的代码从这里开始。
 *
 * 下游（构建插件、文档站）靠它判断「这个模块已经处理过」「运行时段从这里开始」，
 * 不再用正则去认 `__byteveil` / `createRuntime` 这些会变的名字。
 */
export const PRODUCT_MARKER = "/* byteveil:v1 */";

/**
 * 产物没有写运行时初始化行（源码自带 `createRuntime` 绑定）时的标记。
 *
 * 构建插件据此报错，也不必解析 `__byteveil` 初始化行的形状。
 */
export const MISSING_RUNTIME_MARKER = "/* byteveil:runtime-missing */";

/**
 * 运行时入口文件里的标记：构建插件据此跳过运行时自身。
 *
 * 之前靠 `import.meta.resolve` + realpath 推断运行目录，安装方式一变就漏；
 * 标记跟着代码走，不依赖目录布局。
 */
export const RUNTIME_MARKER = "/* byteveil:runtime */";

/** 开边界里变量名之后的固定尾巴：产者与定位函数共用，避免各写一份形状。 */
const INLINE_RUNTIME_OPEN_TAIL = "=(function(){\n";

/**
 * 内嵌运行时包装的**开边界**：`runtime: { mode: "inline" }` 时产物头部的 IIFE 开头。
 *
 * 与 {@link INLINE_RUNTIME_CLOSE} 一起由 `obfuscate()` 拼接，也供展示层（文档站
 * Playground）定位折叠。放在这里是为了让**产者与消费者共用一份形状**：压缩后的
 * 运行时只剩这两处固定换行与产物标记可以锚定，各自写一份正则必然漂。
 */
export function inlineRuntimeOpen(name: string): string {
  return `var ${name}${INLINE_RUNTIME_OPEN_TAIL}`;
}

/** 内嵌运行时包装的**闭边界**（IIFE 末尾 + 分号）。 */
export const INLINE_RUNTIME_CLOSE = "\nreturn createRuntime;\n})();";

/**
 * 在产物文本中定位内嵌运行时段（含包装），返回其下标区间；未内嵌运行时返回 null。
 *
 * 给展示层折叠 / 体积归因用：这一段是机器代码（VM 解释器与解码器），产物里它可能
 * 是压缩后的一整行，直接塞进编辑器既慢又淹没业务代码。
 *
 * 区间从包装那一行开始，不含产物头部标记；标记只用来确认“这段确实是我们写的”，
 * 避免碰巧相同的形状被当成运行时段。
 */
export function inlineRuntimeRange(
  code: string,
): { start: number; end: number } | null {
  const close = code.indexOf(INLINE_RUNTIME_CLOSE);
  if (close === -1) return null;
  const tail = code.lastIndexOf(INLINE_RUNTIME_OPEN_TAIL, close);
  if (tail === -1) return null;
  const start = code.lastIndexOf("\n", tail) + 1;
  // 包装行前面紧贴一行产物标记。
  const marker = start - PRODUCT_MARKER.length - 1;
  if (marker < 0 || !code.startsWith(PRODUCT_MARKER, marker)) return null;
  return { start, end: close + INLINE_RUNTIME_CLOSE.length };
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

/**
 * 拼装最终输出。
 *
 * `sloppyFactoryDecl` 只用于非 module 产物：必须放在最外层（包装 IIFE 之外）
 * 才是非严格脚本作用域，才能拿到宿主原生 sloppy arguments 对象。
 */
export function assembleOutput(
  runtimeSource: string,
  patchedSource: string,
  format: OutputFormat,
  sloppyFactoryDecl = "",
): string {
  const { shebang, body } = splitShebang(patchedSource);
  const prefix = shebang ? `${shebang}\n` : "";

  if (format === "module" || format === "commonjs") {
    // commonjs 与 module 都不包 IIFE：前者依赖 Node 的模块包装提供
    // module / exports / require，顶层声明也不会泄漏到全局。
    return `${prefix}${sloppyFactoryDecl}${runtimeSource}\n${body}`;
  }

  return `${prefix}${sloppyFactoryDecl}(function () {\n${runtimeSource}\n${body}\n})();\n`;
}
