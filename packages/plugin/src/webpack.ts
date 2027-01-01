/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Webpack 插件：自动注册 `@byteveil/plugin/loader`，在模块编译阶段完成虚拟化。
 */

import { fileURLToPath } from "node:url";

import {
  createMatcher,
  toLoaderOptions,
  type ByteveilPluginOptions,
} from "./transform.js";

/**
 * Webpack 插件：自动注册 `@byteveil/plugin/loader`，在模块编译阶段完成虚拟化，
 * 使插件注入的运行时 `import` 能被 webpack 正常解析并打包。
 *
 * 匹配规则与 {@link byteveilPlugin} 相同：命中 `include` 或带文件级
 * `@virtualize-file` 时整文件虚拟化，否则只虚拟化 `@virtualize` 标注的函数；
 * `includeMode: "annotated"` 可让命中文件只虚拟化标注函数。
 *
 * 注册的 module rule 带 `enforce: "post"`，在任何普通 loader（babel、
 * ts-loader 等）之后执行；前置 loader 需保持 ESM 输出，否则注入的运行时
 * `import` 会变成非法语法。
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
    // dist/webpack.js（与 src/webpack.ts 同深度）→ 包根目录的 loader.cjs。
    const loader = fileURLToPath(new URL("../loader.cjs", import.meta.url));

    compiler.options.module ??= {};
    compiler.options.module.rules ??= [];
    compiler.options.module.rules.push({
      // post：在普通 loader（babel / ts-loader / vue 等）之后执行，拿到的
      // 已是转译完成的 ESM 代码；前置 loader 需保持 ESM 输出（babel 用
      // `modules: false`），否则注入的 import 会变成非法语法。
      enforce: "post",
      test: (resource: string) => matches(resource),
      use: [{ loader, options: toLoaderOptions(this.options) }],
    });
  }
}
