/**
 * Vite / Rollup / Rolldown 插件：通过 `transform` 钩子在转译之后虚拟化模块。
 */

import { transformSource, type ByteveilPluginOptions } from "./transform.js";

/**
 * 创建 Vite / Rollup / Rolldown 插件，在 `transform` 阶段虚拟化模块。
 *
 * 默认不处理没有标注的文件：命中 `include` 或带文件级
 * `@virtualize-file` 时整文件虚拟化；否则只虚拟化带 `@virtualize` 标注的函数。
 * `include` 命中时可用 `includeMode: "annotated"` 改为只虚拟化标注函数、其余保持原生。
 * 产物中的运行时 `import` 由插件让 core 写入，入口固定为完整运行时。
 *
 * 插件以 `enforce: "post"` 注册，`transform` 排在其他插件之后，确保拿到的是
 * 转译完成的 ESM 源码。
 *
 * @param options 插件配置，默认值见 {@link ByteveilPluginOptions}
 * @returns 仅实现 `transform` 钩子的插件对象
 * @example
 * ```ts
 * // vite.config.ts
 * import { defineConfig } from "vite";
 * import { byteveilPlugin } from "@byteveil/plugin";
 *
 * export default defineConfig({
 *   plugins: [byteveilPlugin({ seed: 2026 })],
 * });
 * ```
 */
export function byteveilPlugin(options: ByteveilPluginOptions = {}) {
  return {
    name: "byteveil",
    /**
     * 排在其他插件之后执行，先让 esbuild / babel 等把 JSX、TS、新语法转成
     * 标准 ESM，再虚拟化；否则插件拿到的是尚未转译的源码，解析会失败。
     *
     * 注意不能用 `transform.order: "post"`：Vite 会把该钩子排到
     * `vite:import-analysis` 之后，注入的运行时 `import` 得不到改写，dev
     * 下浏览器会收到无法解析的裸模块名。Rollup / Rolldown 忽略该字段，
     * 直接使用时请把插件放在 `plugins` 数组末尾。
     */
    enforce: "post",
    /**
     * @param code 模块源码
     * @param id 模块绝对路径（可能带查询串）
     * @returns 改写结果；不匹配模块或无需改写时返回 `null`，表示源码不变
     *
     * 运行时上下文由 Rollup / Vite / Rolldown 提供，只会用到 `warn`。
     */
    transform(code: string, id: string): { code: string; map: null } | null {
      const result = transformSource(code, options, id);
      if (!result) return null;

      // 用户自定义的 onDiagnostic 优先：所有诊断（含 info）都通过回调发出。
      if (options.onDiagnostic) {
        for (const diagnostic of result.diagnostics) {
          options.onDiagnostic(diagnostic);
        }
      } else {
        // 未配置时，warning 级别诊断转成打包器 warning；info 仅作统计。
        const warn = (
          this as unknown as { warn?: (warning: unknown) => void } | undefined
        )?.warn;
        for (const diagnostic of result.diagnostics) {
          if (diagnostic.severity === "info") continue;
          warn?.call(this, {
            code: diagnostic.code,
            message: diagnostic.message,
            id,
          });
        }
      }

      if (result.code === code) return null;
      return { code: result.code, map: result.map };
    },
  };
}
