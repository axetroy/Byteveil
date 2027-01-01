/**
 * Byteveil 构建插件公共入口。
 *
 * 每个打包器的适配位于独立文件，共用 `transform.ts` 的转换与文件选择逻辑：
 * - `vite.ts`：Vite / Rollup / Rolldown（`byteveilPlugin`）
 * - `webpack.ts`：Webpack（`ByteveilWebpackPlugin`）
 * - `rspack.ts`：Rspack（`ByteveilRspackPlugin`）
 * - `esbuild.ts`：esbuild（`byteveilEsbuildPlugin`）
 */

export { byteveilPlugin } from "./vite.js";
export { ByteveilWebpackPlugin } from "./webpack.js";
export { ByteveilRspackPlugin } from "./rspack.js";
export { byteveilEsbuildPlugin } from "./esbuild.js";
export type { ByteveilPluginOptions } from "./transform.js";
