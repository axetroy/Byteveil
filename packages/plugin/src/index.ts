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

/** Vite / Rollup 插件。 */
export function byteveilPlugin(options: ByteveilPluginOptions = {}) {
  const matches = createMatcher(options);

  return {
    name: "byteveil",
    transform(code: string, id: string): { code: string; map: null } | null {
      if (!matches(id)) return null;
      return transformSource(code, options);
    },
  };
}

/** Webpack 插件（注册 loader，处理进入依赖图的源码模块）。 */
export class ByteveilWebpackPlugin {
  constructor(private readonly options: ByteveilPluginOptions = {}) {}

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
