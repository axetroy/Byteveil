/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Byteveil 构建插件（M5）。
 *
 * - `byteveilPlugin()`：Vite / Rollup 插件（实现 `transform` 钩子）。
 * - `ByteveilWebpackPlugin`：Webpack 插件，自动注册 loader 在模块编译阶段
 *   完成虚拟化，使运行时 import 能被 webpack 正常解析并打包。
 *
 * 插件只负责“对匹配文件调用 obfuscate”，不实现编译逻辑。
 */

import { fileURLToPath } from "node:url";

import {
  createMatcher,
  toObfuscateOptions,
  transformSource,
  type ByteveilPluginOptions,
} from "./transform.js";

export type { ByteveilPluginOptions } from "./transform.js";

/**
 * 创建 Vite / Rollup 插件，在 `transform` 阶段虚拟化模块。
 *
 * 只处理命中 {@link ByteveilPluginOptions.include} 且包含 `@virtualize` 的模块；
 * 默认 `selection: "annotated"`，未标注的函数保持原生实现。
 * 产物中的运行时 `import` 由插件按实际用到的特性自动注入。
 *
 * @param options 插件配置，默认值见 {@link ByteveilPluginOptions}
 * @returns 仅实现 `transform` 钩子的插件对象
 * @example
 * ```ts
 * // vite.config.ts
 * import { byteveilPlugin } from "@byteveil/plugin";
 *
 * export default defineConfig({
 *   plugins: [byteveilPlugin({ seed: 2026 })],
 * });
 * ```
 */
export function byteveilPlugin(options: ByteveilPluginOptions = {}) {
  const matches = createMatcher(options);

  return {
    name: "byteveil",
    /**
     * @param this Rollup / Vite 的插件上下文（只用到 `warn`）
     * @param code 模块源码
     * @param id 模块绝对路径（可能带查询串）
     * @returns 改写结果；不匹配模块或无需改写时返回 `null`，表示源码不变
     */
    transform(
      this: { warn?: (warning: unknown) => void },
      code: string,
      id: string,
    ): { code: string; map: null } | null {
      if (!matches(id)) return null;

      const result = transformSource(code, options, id);
      if (!result) return null;

      // info 只是统计（BYV100），只有 warning 需要出现在构建日志里。
      for (const diagnostic of result.diagnostics) {
        if (diagnostic.severity === "info") continue;
        this?.warn?.({
          code: diagnostic.code,
          message: diagnostic.message,
          id,
        });
      }

      if (result.code === code) return null;
      return { code: result.code, map: result.map };
    },
  };
}

/**
 * Webpack 插件：自动注册 `@byteveil/plugin/loader`，在模块编译阶段完成虚拟化，
 * 使插件注入的运行时 `import` 能被 webpack 正常解析并打包。
 *
 * 匹配规则与 {@link byteveilPlugin} 相同（默认只处理 `.js` / `.mjs`、
 * 排除 `node_modules`，且只虚拟化 `@virtualize` 标注的函数）。
 *
 * @example
 * ```js
 * // webpack.config.mjs
 * import { ByteveilWebpackPlugin } from "@byteveil/plugin";
 *
 * export default { plugins: [new ByteveilWebpackPlugin({ seed: 2026 })] };
 * ```
 */
export class ByteveilWebpackPlugin {
  /**
   * @param options 插件配置，默认值见 {@link ByteveilPluginOptions}
   */
  constructor(private readonly options: ByteveilPluginOptions = {}) {}

  /**
   * 向 webpack 追加一条 module rule：命中匹配规则的模块交给 Byteveil loader。
   *
   * 会就地修改 `compiler.options.module.rules`，因此必须实例化后交给
   * `plugins` 数组，不能在其他时机手动调用。
   *
   * @param compiler webpack 的 Compiler 实例
   */
  apply(compiler: any): void {
    const matches = createMatcher(this.options);
    // dist/index.js → 包根目录的 loader.cjs；源码调试时同样解析到包根。
    const loader = fileURLToPath(new URL("../loader.cjs", import.meta.url));

    compiler.options.module ??= {};
    compiler.options.module.rules ??= [];
    compiler.options.module.rules.push({
      test: (resource: string) => matches(resource),
      use: [{ loader, options: toObfuscateOptions(this.options) }],
    });
  }
}
